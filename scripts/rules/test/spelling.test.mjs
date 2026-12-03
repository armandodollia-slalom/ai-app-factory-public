// Council round 3, F11: the gate's text scans (the cheat words, the deny and load patterns, the statement's
// dependencies) read the code as the compilers read it. A refused word spelled with a unicode escape (Java decodes them
// before it lexes; C# and JavaScript accept them in names), a formatting character (C# drops them from names) or a
// compatibility character (Python reads names in NFKC) is the refused word; a comment marker inside a literal (a
// string, a raw string, an f-string's or interpolated string's field) does not hide the rest of its line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClosureError, closureFiles } from '../lib/closure.mjs';
import { wordsUsed } from '../lib/kernels.mjs';
import { canonical, readCode, readSource, respelled, withoutComments } from '../lib/loads.mjs';
import { lexicalProblems } from '../lib/lexical.mjs';
import { createRequire } from 'node:module';

test('F11: canonical reads every escape, drops formatting characters and folds compatibility characters', () => {
  assert.equal(canonical('\\u0053kipEsc \\uu0053kipEsc'), 'SkipEsc SkipEsc', 'Java: any number of u');
  assert.equal(canonical('Reflect.s\\u{65}t'), 'Reflect.set', 'JavaScript');
  assert.equal(canonical('Set\\U00000056alue'), 'SetValue', 'C#');
  assert.equal(canonical('\\u005cu0041'), 'A', 'an escape that spells another');
  assert.equal(canonical('Set\u200dValue Set\u00adValue'), 'SetValue SetValue', 'C# drops formatting characters from a name');
  assert.equal(canonical('Ａssume ｎever ＲecursionError'), 'Assume never RecursionError', 'NFKC, as Python reads a name');
  assert.equal(canonical('\u212a'), 'K', 'NFC singletons too (Rust reads a name in NFC)');
  assert.equal(canonical('plain'), 'plain');
});

test('F11: a comment marker inside a literal is not a comment, in every literal form', () => {
  const c = (text) => withoutComments(text, 'c').text;
  const py = (text) => withoutComments(text, 'hash').text;
  // Each keeps the code after the literal and still drops the real comment.
  const kept = [
    ['C# interpolated', c, 'var s = $"{f("//")}"; x.SetValue(o, 1); // note', 'SetValue'],
    ['C# verbatim', c, 'var s = @"a""//"; x.SetValue(o, 1); // note', 'SetValue'],
    ['C# verbatim, a doubled quote then a backslash', c, 'var s = @"a""\\"; x.SetValue(o, 1); // note', 'SetValue'],
    ['C# interpolated, a nested brace then a string', c, 'var s = $"{ new[] { "a" }.First() + "}//" }"; x.SetValue(o, 1); // note', 'SetValue'],
    ['Python f-string field, a nested brace then a string', py, 'x = f"{ {\'k\': 1}[\'k\'] + "#" }"; setattr(o, "s", 1)  # note', 'setattr'],
    ['C# raw', c, 'var s = """ a "//" b """; x.SetValue(o, 1); // note', 'SetValue'],
    ['Java text block', c, 'String s = """\n  a "//"\n  """; f.set(o, 1); // note', 'f.set'],
    ['Java text block, an escaped quote run', c, 'String s = """\n  a \\""" "//"\n  """; f.set(o, 1); // note', 'f.set'],
    ['C# one-line raw ending in a backslash, then another raw', c, 'var p = """C:\\temp\\"""; x.SetValue(o, 1); // note\nvar j = """{"a":1}""";', 'SetValue'],
    ['C# one-line raw with leading spaces ending in a backslash, then another raw', c, 'var p = """ C:\\temp\\"""; x.SetValue(o, 1); // note\nvar j = """{"a":1}""";', 'SetValue'],
    ['C# plain string with escaped quotes', c, 'var s = "say \\"//\\""; x.SetValue(o, 1); // note', 'SetValue'],
    ['C# $$ raw with a single brace, then another raw', c, 'var s = $$"""class {{n}} {"""; x.SetValue(o, 1); // note\nvar b = """x""";', 'SetValue'],
    ['Rust raw', c, 'let s = r#"a"//"#; unsafe { } // note', 'unsafe'],
    ['Rust lifetimes', c, 'fn f<\'a>(x: &\'a str) -> &\'a str { let c = \'"\'; let s = "//"; unsafe { x } } // note', 'unsafe'],
    ['Go raw', c, 'var s = `//`; reflect.ValueOf(o) // note', 'reflect'],
    ['a character literal', c, 'char q = \'"\'; String s = "//"; f.set(o, 1); // note', 'f.set'],
    ['Python', py, 'x = "#"; setattr(o, "s", 1)  # note', 'setattr'],
    ['Python prefixed', py, 'x = rb"#"; setattr(o, "s", 1)  # note', 'setattr'],
    ['Python triple', py, 'x = """\n#\n"""; setattr(o, "s", 1)  # note', 'setattr'],
    ['Python f-string field with the same quotes (3.12)', py, 'x = f"{d["#"]}"; setattr(o, "s", 1)  # note', 'setattr'],
  ];
  for (const [what, strip, text, word] of kept) {
    const out = strip(text);
    assert.match(out, new RegExp(word.replace('.', '\\.')), `${what}: ${out}`);
    assert.doesNotMatch(out, /note/, `${what}: the comment is still dropped`);
  }
});

test('F11: a source file is read as its compiler decodes it (a UTF-16 byte-order mark)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spelling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = 'x.SetValue(o, 1);\n';
  fs.writeFileSync(path.join(dir, 'le.cs'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  fs.writeFileSync(path.join(dir, 'be.cs'), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]));
  fs.writeFileSync(path.join(dir, 'bom.cs'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]));
  for (const f of ['le.cs', 'be.cs', 'bom.cs']) assert.equal(readSource(path.join(dir, f)), text, f);
});

test('F11: a deny pattern only a compiler\'s spelling matches is found, the others placed as before', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spelling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = { rules: { comments: 'c' } };
  fs.writeFileSync(path.join(dir, 'a.cs'), 'var s = "\\u00e9"; x.SetValue(o, 1);\n');
  fs.writeFileSync(path.join(dir, 'b.cs'), 'x.Set\\u0056alue(o, 1); // the \\u0041 in a comment\n');
  const SET = '\\.\\s*SetValue\\s*\\(';
  assert.equal(respelled(readCode(dir, 'a.cs', pack), SET), null, 'an escape elsewhere changes nothing');
  assert.equal(respelled(readCode(dir, 'b.cs', pack), SET), '.SetValue(');
});

// The member's attacks (J1, P1, P2) and the same class on every other kernel's language, at the scan the gate runs on
// the verified and shipped files (the real-verifier runs are in native-gate.test.mjs and verus-gate.test.mjs).
test('F11: each kernel\'s cheat scan refuses a cheat however the compiler lets it be spelled', () => {
  const cases = [
    ['openjml', 'J1: an escaped @SkipEsc', '@org.jmlspecs.annotation.\\u0053kipEsc\npublic static int step(int s) { return s; }\n', /unicode escape|@SkipEsc/],
    ['openjml', 'an escape that ends a comment', '// note \\u000a //@ assume false;\n', /unicode escape|assume/],
    ['nagini', 'P1: a fullwidth Assume', 'def step(s: int) -> int:\n    Ａssume(False)\n    return s\n', /Assume/],
    ['nagini', 'a cheat after a "#" in a string', 'x = "#"; Assume(False)\n', /Assume/],
    ['nagini', 'a cheat after a "#" in an f-string field', 'x = f"{d["#"]}"; Assume(False)\n', /Assume/],
    ['gobra', 'a fullwidth assume', '// @ ａssume false\nfunc Step() {}\n', /assume/],
    ['gobra', 'a formatting character in a word', '// @ trus\u200dted\nfunc Step() {}\n', /trusted/],
    ['verus', 'a cheat after a "//" in a string', 'fn f() { let s = "//"; unsafe { } }\n', /unsafe/],
    ['verus', 'a cheat after a raw string', 'fn f() { let s = r#"a"//"#; unsafe { } }\n', /unsafe/],
    ['lean', 'an escaped word in Lean', 'theorem t : 1 = 2 := by\n  exact \\u0073orry\n', /sorry/],
  ];
  for (const [tool, what, text, want] of cases) assert.match(wordsUsed(tool, text, undefined, 'code').join('\n'), want, `${tool}: ${what}`);
  // What stays allowed: a refused word only in a comment, an escaped backslash in a Java string, a UTF-8 coding comment.
  assert.deepEqual(wordsUsed('nagini', '# coding: utf-8\nx = 1  # we Assume nothing\n'), []);
  assert.deepEqual(wordsUsed('openjml', 'String s = "\\\\u0041";\n'), []);
});

// A native statement uses only its verifier's library: a dependency spelled with an escape (javac decodes it before it
// lexes) is a dependency.
test('F11: a native statement\'s dependency spelled with a unicode escape is found', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spelling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'Spec.java'), '\\u0069mport java.io.File;\npublic final class Spec {}\n');
  assert.throws(() => closureFiles('openjml', dir, 'Spec.java'), (e) => e instanceof ClosureError && /cannot read the dependency on line 1 of Spec\.java: "import java\.io\.File;"/.test(e.message));
});

// The lexical gate (the owner's ruling after round 3): in the files a rule's verdict reads, the code outside string
// literals is plain ASCII with no escape sequence, in every language, so no spelling can mean another word to the
// compiler than to the gate. Strings and plain comments may hold anything; JML's and Gobra's annotation comments are code.
test('lexical gate: an escape or a character that is not ASCII outside a string literal is refused, in every language', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexical-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ts = createRequire(import.meta.url)('typescript');
  const check = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return lexicalProblems(dir, [name], { ts }).join('\n');
  };
  const refused = [
    ['A.java', '@org.jmlspecs.annotation.\\u0053kipEsc\nclass A {}\n', /a unicode escape/],
    ['B.java', 'class B { String s = "\\u0041"; }\n', /a unicode escape/],
    ['C.java', 'class C {\n    //@ \u0430ssume false;\n}\n', /U\+0430/],
    ['a.py', 'def step(s):\n    \u{1D400}ssume(False)\n', /not ASCII \(U\+1D400\)/],
    ['b.py', 'def \uff4ever(n):\n    return n\n', /not ASCII/],
    ['a.go', 'package a\n\n// @ \uff41ssume false\nfunc F() {}\n', /not ASCII/],
    ['a.rs', 'fn f() { let \u00e9 = 1; }\n', /not ASCII/],
    ['A.cs', 'class A { void F() { x.Set\\u0056alue(o, 1); } }\n', /an escape sequence/],
    ['a.mjs', "export const run = ev\\u0061l('1');\n", /an escape sequence/],
    ['b.ts', 'export const \u00e9t\u00e9 = 1;\n', /not ASCII/],
  ];
  for (const [name, text, want] of refused) assert.match(check(name, text), want, name);
  const allowed = [
    ['D.java', 'class D {\n    // caf\u00e9, a plain comment\n    String s = "caf\u00e9";\n    /*@ ensures \\result == 0; @*/\n    int f() { return 0; }\n}\n'],
    ['c.py', '# caf\u00e9\ns = "caf\u00e9 \\u00e9"\nx = 1 + \\\n    2\n'],
    ['b.go', 'package b\n\n// caf\u00e9\nvar s = "caf\u00e9"\nvar r = `\u00e9`\n'],
    ['B.cs', 'class B { string s = $"caf\u00e9 {1}"; } // caf\u00e9\n'],
    ['c.mjs', "// caf\u00e9\nexport const s = 'caf\u00e9 \\u00e9', t = `\u00e9 ${1}`, r = /\u00e9/;\n"],
    ['Spec.lean', 'theorem \u03b1 : True := trivial\n'],
  ];
  for (const [name, text] of allowed) assert.equal(check(name, text), '', name);
  assert.match(lexicalProblems(dir, ['c.mjs'], { ts: null }).join('\n'), /no TypeScript compiler to read it with \(failing closed\)/);
});
