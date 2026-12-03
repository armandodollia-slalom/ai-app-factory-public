// What a file loads, read by a parser instead of a pattern (council round 3, SOL-06: a comment between `import` and its
// specifier hid a side-effect import from the pattern). A pack's `imports.parser` names how its files are read:
//   typescript  the TypeScript compiler's syntax tree (from the pack's rule tooling): every import and re-export with a
//               module specifier, `import x = require(...)`, and every `import(...)` and `require(...)` call; a load
//               whose specifier is not a string the parser can read is a problem (the check cannot follow it).
// The deny patterns (`imports.deny`, `surface.deny`) are matched on the file without its comments, by the pack's
// `comments` (`typescript`: the compiler's; `c`: `//` and `/* */`; `hash`: Python's `#`), so a comment cannot split what
// they look for; every match is placed back in the file as written. `surface.deny` reads the code without its string
// literals too (withoutLiterals), but in an entry that names a member in a string.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export class LoadsError extends Error {}

// The pack's TypeScript compiler, from its rule tooling, never the checkout's: the one loader of the surface check's
// classifier, its import list and module resolver, and the receiver typing. Throws LoadsError when it is missing.
export function toolingTs(tooling) {
  try {
    return createRequire(path.join(tooling ?? '/nonexistent', 'package.json'))('typescript');
  } catch {
    throw new LoadsError(`the pack's rule tooling (${tooling ?? 'none'}) has no typescript package: the gate reads the code (its writes, its imports, its types) with that compiler only, so it fails closed (factory rules install-toolchains installs it)`);
  }
}

// The load a TypeScript or JavaScript syntax node is, the one reader of it (council round 7, R7-CC-2: the import list and
// the surface check's load rules read loads here): { specifier, dynamic } for an import or export from (`specifier` its
// module, `dynamic` false), `import x = require(...)` (false), and an `import(...)` or `require(...)` call (true, its
// first argument, which may be no literal or missing); {} for any other node.
export function loadOf(ts, node) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) return { specifier: node.moduleSpecifier, dynamic: false };
  if (ts.isExternalModuleReference(node)) return { specifier: node.expression, dynamic: false };
  const call = ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'));
  return call ? { specifier: node.arguments[0] ?? null, dynamic: true } : {};
}
// Whether a load's specifier is a string the parser reads as written.
export const literalSpecifier = (ts, e) => Boolean(e) && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));

// The loads of `text` (a file of the checkout): { specs: [string], problems: [string] }.
export function tsLoads(ts, file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const specs = [];
  const problems = [];
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n) => {
    const load = loadOf(ts, n);
    if ('specifier' in load) {
      if (literalSpecifier(ts, load.specifier)) specs.push(load.specifier.text);
      else problems.push(`cannot follow the load on line ${line(n)} of ${file}: ${text.split('\n')[line(n) - 1].trim().slice(0, 100)} (its module is not a string; failing closed)`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { specs, problems };
}

// `text` without its comments, by the parser `kind` names: { text, at(i) }, `at` mapping an index of the result back to
// `text`. A comment is dropped, or replaced by one space where it separated two identifier characters (`new/**/Function`
// is `new Function`, `Assembly./**/Load` is `Assembly.Load`), so a pattern sees the code as the compiler does.
export function withoutComments(text, kind, { ts = null, file = 'file.ts' } = {}) {
  const ranges = ({ typescript: () => tsComments(ts, file, text), c: () => cComments(text), hash: () => hashComments(text) }[kind]?.() ?? []).sort((a, b) => a.pos - b.pos);
  const word = (ch) => /[\w$]/.test(ch ?? '');
  const segments = [];
  let out = '';
  let from = 0;
  for (const { pos, end } of ranges) {
    if (pos < from) continue;
    segments.push({ out: out.length, orig: from });
    out += text.slice(from, pos);
    if (word(text[pos - 1]) && word(text[end])) {
      segments.push({ out: out.length, orig: pos });
      out += ' ';
    }
    from = end;
  }
  segments.push({ out: out.length, orig: from });
  out += text.slice(from);
  const at = (i) => {
    let s = segments[0];
    for (const seg of segments) if (seg.out <= i) s = seg;
    return s.orig + (i - s.out);
  };
  return { text: out, at };
}

// The comment ranges of a TypeScript file: before and after every node, as the compiler attaches them.
function tsComments(ts, file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const ranges = new Map();
  const add = (list) => (list ?? []).forEach((r) => ranges.set(r.pos, r));
  const visit = (n) => {
    add(ts.getLeadingCommentRanges(text, n.pos));
    add(ts.getTrailingCommentRanges(text, n.end));
    for (const child of n.getChildren(sf)) visit(child);
  };
  visit(sf);
  return [...ranges.values()];
}

// A C-family (`c`: Java, C#, Go, Rust) or Python (`hash`) file's comments and literals: { comments, literals }, each a
// list of { pos, end }. Literals are strings (C# verbatim, interpolated and raw strings, Java text blocks, Rust raw
// strings, Go raw strings, Python strings of any prefix) and character literals (a Rust lifetime is not one); an
// interpolated string's `{...}` fields are code, outside its literal ranges. Where the reading is unsure it takes a
// literal: a comment it misses is scanned as code, which fails closed, never code as a comment.
export function lexed(text, kind) {
  const lex = { comments: [], literals: [] };
  // A literal with no end (`end` null) is a misreading, since no compiler takes an unclosed string: it is recorded as
  // none, so the rest of the text reads as code, which fails closed (council round 17, SOL-66).
  const literal = (pos, end) => (end === null ? text.length : (lex.literals.push({ pos, end }), end));
  const field = (j) => scanCode(text, j, true, step);
  const cStep = (i) => {
    const two = text.slice(i, i + 2);
    if (two === '//' || two === '/*') return comment(text, i, two === '//' ? '\n' : '*/', lex.comments);
    if (text[i] === '"') return cString(text, i, { field, literal });
    if (text[i] === '`') return literal(i, closing(text, '`', i + 1));
    const char = text[i] === "'" ? CHAR.exec(text.slice(i, i + 16)) : null;
    return char ? literal(i, i + char[0].length) : text[i] === "'" ? i + 1 : null;
  };
  const pyStep = (i) => {
    if (text[i] === '#') return comment(text, i, '\n', lex.comments);
    return text[i] === '"' || text[i] === "'" ? pyString(text, i, { field, literal }) : null;
  };
  const step = kind === 'hash' ? pyStep : cStep;
  scanCode(text, 0, false, step);
  return lex;
}
const cComments = (text) => lexed(text, 'c').comments;
const hashComments = (text) => lexed(text, 'hash').comments;

// A character literal (a lifetime does not match): an escape, or one character (a surrogate pair is two).
const CHAR = /^'(?:\\[\s\S][^'\n]{0,9}|[^\\'\n]{1,2})'/;

// Scans code from `i` with the language's `step` (where the comment or literal starting at an index ends, or null); in
// an interpolation field (`hole`), up to the `}` that closes it. Returns where it stopped.
function scanCode(text, i, hole, step) {
  let depth = 0;
  while (i < text.length) {
    const next = step(i);
    if (next !== null) i = next;
    else if (hole && text[i] === '}' && !depth) return i;
    else {
      if (hole) depth += text[i] === '{' ? 1 : text[i] === '}' ? -1 : 0;
      i++;
    }
  }
  return i;
}

// A comment from `i` to `close` (its end line, or `*/`), recorded; returns where it ends.
function comment(text, i, close, ranges) {
  const at = text.indexOf(close, i + 2);
  const end = at < 0 ? text.length : close === '\n' ? at : at + close.length;
  ranges.push({ pos: i, end });
  return end;
}

// Just past the next `close` from `i`, or null when there is none.
const closing = (text, close, i) => {
  const at = text.indexOf(close, i);
  return at < 0 ? null : at + close.length;
};

// How many `char` (a quote, a brace) run from `i`.
const repeats = (text, i, char) => {
  let n = 0;
  while (text[i + n] === char) n++;
  return n;
};

// Text after a C# raw string's opening quotes on their line (sticky: tested from `lastIndex`).
const ONE_LINE = /[ \t]*\S/y;

// Where the C-family string opened at `i` ends (just past it), recorded as literals (`literal(pos, end)`) but for its
// interpolation fields, scanned as code by `field(j)`: a Rust raw string (r#"..."#), a C# raw string or a Java text
// block (three quotes or more), a C# verbatim (@) or interpolated ($) string, or a plain one. A C# string with `@` is
// verbatim whatever quotes follow its first (`@""""` is one quote): a raw string never takes `@` (council round 17,
// SOL-66). A raw string with text after its opening quotes on their line is C#'s one-line form (a Java text block starts
// a line), which has no escapes: `"""C:\temp\"""` ends at its own quotes. A raw string's field opens at as many braces
// as its prefix has `$`: in `$$"""{ {{n}} }"""` a single brace is text (council round 18, acceptance H3).
function cString(text, i, { field, literal }) {
  const before = text.slice(Math.max(0, i - 8), i);
  const raw = /(?:^|[^\w])[bc]?r(#*)$/.exec(before);
  if (raw) return literal(i, closing(text, `"${raw[1]}`, i + 1));
  const prefix = /[$@]*$/.exec(before)[0];
  const verbatim = prefix.includes('@');
  const opened = repeats(text, i, '"');
  if (!verbatim && opened === 2) return literal(i, i + 2);
  const run = !verbatim && opened >= 3 ? opened : 1;
  ONE_LINE.lastIndex = i + run;
  const escape = verbatim ? '""' : run >= 3 && ONE_LINE.test(text) ? null : '\\';
  const dollars = prefix.split('$').length - 1;
  const braces = run >= 3 ? dollars : 1;
  return stringEnd(text, i, run, { close: (j) => (repeats(text, j, '"') >= run ? run : 0), escape, field: dollars ? field : null, braces, literal });
}

// Where the Python string opened at `i` ends (just past it), recorded as literals but for an f-string's replacement
// fields, scanned as code by `field(j)`.
function pyString(text, i, { field, literal }) {
  const prefix = /(?:^|[^\w])([rRbBuUfFtT]{1,2})$/.exec(text.slice(Math.max(0, i - 3), i))?.[1] ?? '';
  const close = text.slice(i, i + 3) === text[i].repeat(3) ? text[i].repeat(3) : text[i];
  return stringEnd(text, i, close.length, { close: (j) => (text.startsWith(close, j) ? close.length : 0), field: /[fFtT]/.test(prefix) ? field : null, literal });
}

// Just past the end of the string opened at `start` (its opening quotes `open` long): `close(j)` the length of the
// closing quotes at `j` (0: none); `escape` what escapes: a backslash the next character (the default), `""` a quote
// (a C# verbatim string), null nothing (a C# one-line raw string). `field`, when the string interpolates, scans a field
// as code from `braces` braces to its closing brace. Each stretch of the string between its fields is recorded by
// `literal(pos, end)`, `end` null for a string that never closes.
function stringEnd(text, start, open, { close, escape = '\\', field = null, braces = 1, literal }) {
  let from = start;
  let j = start + open;
  while (j < text.length) {
    const end = close(j);
    if (escape && text.startsWith(escape, j)) j += 2;
    else if (end) return literal(from, j + end);
    else if (field && text[j] === '{') {
      const run = repeats(text, j, '{');
      if (!opensField(run, braces)) j += run;
      else {
        literal(from, j + run);
        j = field(j + run);
        from = j;
        j++;
      }
    } else j++;
  }
  return literal(from, null);
}

// Whether a run of `run` opening braces in an interpolated string ends in a field that opens at `braces`: with one, `{{`
// is a brace, so an odd run; with more (a C# raw string's `$$`), a shorter run is text.
const opensField = (run, braces) => (braces === 1 ? run % 2 === 1 : run >= braces);

// How the compilers read what is written (council round 3, F11), all at once: every unicode escape decoded (`\uXXXX`,
// which Java decodes before it reads anything else, in comments and strings too, and C# and JavaScript accept in names;
// `\u{...}`; C#'s `\UXXXXXXXX`), formatting characters dropped (C# drops them from names), and NFKC (Python's reading of a
// name, which folds Rust's NFC). It reads more than any one compiler does, so a scan of a text as written and as read
// here misses no spelling a compiler accepts of what it looks for; one only a string spells fails closed too.
const ESCAPE = /\\u+([0-9a-fA-F]{4})|\\u\{([0-9a-fA-F]{1,6})\}|\\U([0-9a-fA-F]{8})/g;
export function canonical(text) {
  let out = String(text);
  // An escape that spells a backslash can spell another escape (\u0041): read until nothing changes.
  for (let next = decode(out); next !== out; next = decode(out)) out = next;
  return out.replace(/\p{Cf}/gu, '').normalize('NFKC');
}
const decode = (text) => text.replace(ESCAPE, (m, a, b, c) => {
  const code = parseInt(a ?? b ?? c, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : m;
});

// A source file as its compiler decodes it: UTF-16 when it starts with that byte-order mark (C# and TypeScript read
// it), else UTF-8 (a UTF-8 byte-order mark dropped).
export function readSource(file) {
  const bytes = fs.readFileSync(file);
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  return utf16 ? new TextDecoder(utf16).decode(bytes.subarray(2)) : new TextDecoder('utf-8').decode(bytes);
}

// A file of the checkout as the deny patterns read it: { text, code, read, at, line(i) }: `code` without its comments
// (by the pack's `comments`), `read` the same as the compilers read it (canonical; null when that is the text as
// written), `at` placing an index of `code` in `text`, `line` the line of an index of `code`.
export function readCode(root, rel, pack, ts = null) {
  const text = readSource(path.join(root, rel));
  const kind = pack?.rules?.comments;
  const strip = (t) => withoutComments(t, kind, { ts: kind === 'typescript' ? ts : null, file: rel });
  const { text: code, at } = strip(text);
  const read = canonical(text);
  const line = (i) => text.slice(0, at(i)).split('\n').length;
  return { text, code, read: read === text ? null : strip(read).text, at, line, lineText: (i) => text.split('\n')[line(i) - 1].trim().slice(0, 100) };
}

// A file of readCode with its string and character literals blanked as well (each character a space, a line break
// kept, so every index stays where it was): what a pattern that reads code only (a keyword: C#'s `dynamic`, Rust's
// `unsafe`) matches, so a word in a log message is no code (council round 16, acceptance H). An interpolated string's
// fields stay, being code. Only for the C-family and Python readers (`lexed`); any other file is returned as it is.
export function withoutLiterals(f, kind) {
  if (kind !== 'c' && kind !== 'hash') return f;
  const blank = (t) => blankSpans(t, lexed(t, kind).literals);
  return { ...f, code: blank(f.code), read: f.read === null ? null : blank(f.read) };
}

// `text` with each of `spans` ({ pos, end }, in any order) blanked: each character a space, a line break kept, so every
// index and line stays where it was. The one way the gate blanks what lexed found.
export function blankSpans(text, spans) {
  const out = text.split('');
  for (const { pos, end } of spans) for (let i = pos; i < Math.min(end, out.length); i++) if (out[i] !== '\n') out[i] = ' ';
  return out.join('');
}

// A match of `pattern` in a file (readCode) that only the compilers' reading of it has (an escape, a formatting or a
// compatibility character spells it): its text, or null. Such a match is never placed or judged: it fails closed.
export function respelled(f, pattern) {
  if (f.read === null) return null;
  const all = (t) => [...t.matchAll(new RegExp(pattern, 'g'))].map((m) => m[0]);
  const written = all(f.code);
  const read = all(f.read);
  return read.length > written.length ? (read.find((m) => !written.includes(m)) ?? read[0]) : null;
}
