// The lexical gate (council round 3, the owner's ruling after F11, R3-1 and R3-3): scans that match spellings keep
// losing to the compilers' own reading of a name (Java's unicode escapes, Python's NFKC, C#'s and JavaScript's escaped
// names), so in every file a rule's verdict reads (its area, the verified and shipped code, its statement, proofs and
// check) the code outside string literals must be plain ASCII with no escape sequence. What the gate's scans and parsers
// then read is what the compiler reads: the whole respelling class is refused before any of them runs.
//   Java      no unicode escape anywhere (javac decodes them before it lexes, in comments and strings too); JML
//             annotation comments (`//@`, `/*@`, `//+KEY@`) are code, its backslash keywords (`\result`) allowed
//   Go        Gobra's annotation comments (`// @`, `/*@`) are code
//   Python    a backslash ends a line only (line joining)
//   C#, Rust  as Java without the escape rule (C# reads escapes in names, Rust none outside literals)
//   JS, TS    the TypeScript compiler's tokens: every token but a string, template or regular expression literal
// Plain comments may hold anything. Lean is read by Lean's own checks on the compiled proofs (its names are often not
// ASCII), so it is not read here.
import path from 'node:path';
import { lexed, readSource } from './loads.mjs';

const LANGUAGES = { '.java': 'java', '.go': 'go', '.rs': 'rust', '.cs': 'csharp', '.py': 'python', '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts', '.js': 'ts', '.jsx': 'ts', '.mjs': 'ts', '.cjs': 'ts' };
// Comments that hold code: JML's (Java) and Gobra's (Go).
const ANNOTATION = { java: /^\/[/*][+-]?\w*@/, go: /^\/[/*]\s*@/ };
const JAVA_ESCAPE = /(?<!\\)(?:\\\\)*\\u+[0-9a-fA-F]{4}/g;

// The language the lexical gate reads a file as, or null (a file it does not read).
export const lexicalLanguage = (file) => LANGUAGES[path.extname(file).toLowerCase()] ?? null;

// The problems of the files `files` (checkout paths under `root`): `<file>:<line>: <what>`. `ts`: the TypeScript compiler
// (the pack's rule tooling), needed for a JavaScript or TypeScript file; without it such a file fails closed.
export function lexicalProblems(root, files, { ts = null } = {}) {
  return files.flatMap((rel) => {
    const language = lexicalLanguage(rel);
    if (!language) return [];
    const text = readSource(path.join(root, rel));
    const found = language === 'ts' ? tsFindings(ts, rel, text) : codeFindings(language, text);
    const line = (i) => text.slice(0, i).split('\n').length;
    return found.slice(0, 5).map(({ at, what }) => `${rel}:${line(at)}: ${what} (the gate reads only plain ASCII code, so no spelling means another word to the compiler)`);
  });
}

// The findings of a C-family or Python file: [{ at, what }].
function codeFindings(language, text) {
  const { comments, literals } = lexed(text, language === 'python' ? 'hash' : 'c');
  const plain = comments.filter((c) => !ANNOTATION[language]?.test(text.slice(c.pos, c.end)));
  const outside = [...literals, ...plain].sort((a, b) => a.pos - b.pos);
  const found = language === 'java' ? [...text.matchAll(JAVA_ESCAPE)].map((m) => ({ at: m.index, what: 'a unicode escape (Java reads it before anything else, in comments and strings too)' })) : [];
  let from = 0;
  for (const r of [...outside, { pos: text.length, end: text.length }]) {
    if (r.pos > from) found.push(...codeSpan(language, text, from, r.pos));
    from = Math.max(from, r.end);
  }
  return found.sort((a, b) => a.at - b.at);
}

// A backslash that is no escape: Python's line joining, JML's keywords (`\result`, `\old`; a unicode escape is refused
// on its own).
const BACKSLASH_OK = { python: /^\\\r?\n/, java: /^\\[A-Za-tv-z_]/ };

// The findings in the code from `from` to `to`: a character that is not ASCII, a backslash (but Python's line joining).
function codeSpan(language, text, from, to) {
  const found = [];
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) found.push({ at: i, what: `a character that is not ASCII (U+${text.codePointAt(i).toString(16).toUpperCase().padStart(4, '0')}) outside a string literal` });
    else if (text[i] === '\\' && !BACKSLASH_OK[language]?.test(text.slice(i, i + 3))) found.push({ at: i, what: 'an escape sequence outside a string literal' });
  }
  return found;
}

// The findings of a JavaScript or TypeScript file, from the compiler's tokens: every token but a literal.
function tsFindings(ts, file, text) {
  if (!ts) return [{ at: 0, what: 'a JavaScript or TypeScript file, and no TypeScript compiler to read it with (failing closed)' }];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const literal = new Set([ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail, ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.JsxText]);
  const found = [];
  const visit = (node) => {
    const children = node.getChildren(sf);
    if (children.length) return children.forEach(visit);
    if (literal.has(node.kind)) return;
    const start = node.getStart(sf);
    const token = text.slice(start, node.end);
    const at = token.search(/[\u0080-\uffff]|\\/);
    if (at >= 0) found.push({ at: start + at, what: /\\/.test(token[at]) ? 'an escape sequence outside a string literal' : 'a character that is not ASCII outside a string literal' });
  };
  visit(sf);
  return found;
}
