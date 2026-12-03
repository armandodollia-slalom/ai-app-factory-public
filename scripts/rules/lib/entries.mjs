// A model rule's entry points (its adapter's `surface.json` `entryPoints`), the one grammar every reader of them shares,
// and what the C# reader judges in the state's files (council round 10, SOL-41: an entry point whose result depended on
// an input the locked adapter never passes, a parameter, `arguments`, another order's state, a module variable or a
// setter, was proved while it paid a cancelled order; round 11, R11-1 and SOL-44: a public field, a static readonly
// array). The surface.json is part of the rule's locked adapter, so each entry's exact parameter list is locked with it.
//
//   pay()                 an instance method (or a property) of the guarded class, called with no argument
//   pay(amount)           ... called with one, named `amount` in the code
//   get status()          an instance getter (an accessor's kind is its own: `status()` does not cover it)
//   static make()         a static member
//   constructor(), Order()  the constructor (TypeScript's name, the class's name)
//   src/x.mjs#pay()       the function `pay` of that file
//
// No setter is an entry point, and a parameter is a plain name: no default, optional or rest parameter.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankSpans, lexed } from './loads.mjs';
import { checkoutPath, escapeRe, fileUri, isInside } from '../../pipeline/lib/util.mjs';
import { HIGHLIGHT_KIND, STATE_KINDS, SYMBOL_KIND, flatSymbols, innermost, offsets, positionAt } from './lsp-symbols.mjs';

// An entry point's kinds: a static member, an instance getter, any other instance member (or the constructor); a
// setter's kind, which no entry point has.
export const ENTRY_KIND = Object.freeze({ STATIC: 'static', GETTER: 'get', INSTANCE: 'instance', SETTER: 'set' });
const ENTRY = /^(?:(static|get)\s+)?([^\s()]+)\s*\(([^()]*)\)$/;
const NAME = /^[A-Za-z_$][\w$]*$/;

// The entry points by name, kind and parameters: [{ name, kind: 'static' | 'get' | 'instance', params: [names] }].
// Throws why an entry does not follow the grammar (the surface check then fails closed).
export function entryKinds(entryPoints) {
  return entryPoints.map((e) => {
    const m = ENTRY.exec(String(e).trim());
    const params = m ? m[3].split(',').map((p) => p.trim()).filter(Boolean) : null;
    if (!m || !params.every((p) => NAME.test(p))) throw new Error(`the entry point "${e}" names no parameter list of plain names (pay(), pay(amount), get status(), static make(), constructor()): each entry's exact signature is part of the locked adapter`);
    return { name: m[2], kind: m[1] ?? ENTRY_KIND.INSTANCE, params };
  });
}

// Why an entry point's input that is not one of its declared parameters fails (the input rule), for every language's
// problem text: one statement of it.
export const INPUT_RULE = 'the input rule: an entry point\'s result depends only on what the locked adapter passes (its declared parameters, its own object\'s guarded state), so it takes exactly the parameters surface.json names (no default, optional, rest, params, ref or out one), no setter of the guarded class is reachable, no guarded state of another object is read or written, and the guarded class, and what it calls or constructs in any file of the app, reads only its parameters and locals, the private fields of this (#private in TypeScript), constants holding a primitive literal, and calls of the app\'s functions (read in turn) or of a package surface.json lists in trustedPackages (anything else, a public field, an auto-property of another file, a base class\'s state, a member of a function or class, a static array, an imported or global value, a built-in module\'s function, fails; one call is exempt, the write-only sink: a method of the app called on this whose body only appends its one parameter to a List or HashSet field of its class, making it first when it is null (eShop\'s Entity.AddDomainEvent), in any file, a base class outside the rule\'s area included, since nothing the entry points decide can depend on what it appends; the event it appends, its construction (`new` of an event type in any file) and its data (a base class\'s Id included), is an output, not read, but any other call in it is, and any other read of the sink\'s field fails)';

// Why code the entry points run fails when it is outside the rule's area (council round 14, SOL-59: the gate proves a
// rule only for a change that touches its area, so a later edit of a helper the entry points call, in another file,
// changed what the rule decides with no proof run): the owner widens the area to the file, and every later edit of it
// gates the rule. The one statement of it for every reader.
export const areaRule = (file) => `the area rule: ${file} holds code the rule's entry points run, outside the rule's area, so a change to it alone would run no proof; the owner adds ${file} to the rule's area`;

// What the C# reader refuses in the signatures of the state's files (the dotnet pack's `surface.entries`): a method or
// constructor named like an entry point whose parameters are not exactly the entry's (a default value, `params`, `ref`,
// `out`, `in` or `this` included), each { line, name }. Read from the file's text with its comments and literals blanked
// (loads.mjs lexed), so a name in a string is none. What the code reads is csharpReads'.
export function csharpSignatures(text, entries) {
  const code = blanked(text);
  return signatureProblems(code, entries).map(({ at, name }) => ({ line: lineOf(code, at), name }));
}
const lineOf = (text, at) => text.slice(0, at).split('\n').length;

// Each declaration named like an entry point whose parameters are not exactly one of the entry's: [{ at, name }].
// A declaration is `Name(...)` after no `.` or `new`, followed by its body (`{`, `=>`), a constructor initializer or
// `where`, or a class's primary constructor (`class Order(...)`).
function signatureProblems(code, entries) {
  const byName = new Map();
  for (const e of entries) byName.set(e.name, [...(byName.get(e.name) ?? []), e]);
  const out = [];
  for (const m of code.matchAll(/(?<![\w.@])(@?[A-Za-z_]\w*)\s*\(/g)) {
    const wanted = byName.get(m[1].replace(/^@/, ''));
    const before = code.slice(0, m.index).trimEnd();
    if (!wanted || /(?:^|[^\w])new$/.test(before) || before.endsWith('.')) continue;
    const close = matching(code, m.index + m[0].length - 1);
    const primary = /(?:^|[^\w])(?:class|struct|record)$/.test(before);
    if (!primary && !/^(?:\{|=>|:\s*(?:this|base)\s*\(|where\b)/.test(code.slice(close + 1).trimStart())) continue;
    const list = code.slice(m.index + m[0].length, close);
    const params = parameters(list);
    if (params && wanted.some((e) => e.params.length === params.length && e.params.every((p, i) => p === params[i]))) continue;
    out.push({ at: m.index, name: `${m[1]}(${list.replace(/\s+/g, ' ').trim()}), declared ${wanted.map((e) => `${e.name}(${e.params.join(', ')})`).join(' or ')}` });
  }
  return out;
}

// The parameter names of a C# parameter list, or null when one is not a plain `Type name` (a default value, a modifier).
function parameters(list) {
  const parts = topLevel(list, ',').map((p) => p.trim().replace(/^(?:\[[^\]]*\]\s*)+/, ''));
  if (parts.length === 1 && parts[0] === '') return [];
  const names = parts.map((p) => (/=|^(?:ref|out|in|params|this|scoped|readonly)\b/.test(p) ? null : /\s(@?[A-Za-z_]\w*)$/.exec(p)?.[1].replace(/^@/, '') ?? null));
  return names.every(Boolean) ? names : null;
}

// `text` split at each `sep` outside brackets of any kind.
function topLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if ('([{<'.includes(text[i])) depth++;
    else if (')]}>'.includes(text[i])) depth--;
    else if (text[i] === sep && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  return [...parts, text.slice(from)];
}

// The index of the bracket that closes the one at `open` (the end of the text when none does).
function matching(text, open) {
  const pair = { '(': ')', '{': '}', '[': ']' }[text[open]];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === pair && --depth === 0) return i;
  }
  return text.length;
}

// A C-family file's text with each comment and literal blanked to spaces (its lines kept), so a name inside one is none.
function blanked(text) {
  const { comments, literals } = lexed(text, 'c');
  return blankSpans(text, [...comments, ...literals]);
}

// Whether the write of a guarded member at `offset` in a C# file's text is on the object's own state: `this.X` or a bare
// `X`, as its own statement (after `;`, `{`, `}`, `)`, `else` or `=>`), ended by a `;` before any bracket around it
// closes (an object initializer's `}` comes first). Never `other.X`, an object initializer (`new Order { X = ... }`,
// `with { X = ... }`), a tuple or a `ref`/`out` argument (council round 10, SOL-41: another instance's state); the
// member's own initializer is no write (surface.mjs writers). Unsure readings count as another's.
export function csharpOwnWrite(text, offset) {
  const code = blanked(text);
  if (!statementAt(code, offset)) return false;
  let depth = 0;
  for (let i = offset; i < code.length; i++) {
    const c = code[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && c === ';') return true;
  }
  return false;
}

// What the C# code the entry points run reads (council round 11, the lead's ruling on R11-1 and SOL-44: a list of the
// static state to refuse passed a static readonly array and a public field), as the language server binds each name
// (its semantic tokens: a parameter, a local, a field, a property, a method, a type, a keyword) and where it declares it
// (its definitions). The code read is each entry point of a class declaring the guarded state, and what it calls or
// constructs in any file of the app (council round 13, SOL-57: a feature flag another file held turned the rule off),
// read the same way, in turn, with the declarations of the fields it reads. A name is read only as
//   a parameter or a local of the member being read
//   a private instance field of this (implicit or `this.`), the guarded state, a private auto-property, each of a plain
//   type, a property with a body (read in turn)
//   a constant, an enum member, a static readonly field holding a literal
//   a method called (read in turn), a type of the app constructed (its constructor read in turn), a library exception or
//   an empty collection constructed (new InvalidOperationException(...), new List<T>())
// and no member of a value is read (council round 12, SOL-48 and C12-4: a field holding an object, or an exception the
// class threw, came back with a member another file set; a property pattern reads one too). Anything else fails: a
// field or auto-property that is not private (internal included), any other static field or property (a static readonly
// array, another class's, DateTime.Now), an event, a library function called on a type (Environment...), a method taken
// as a value, a construction of another library type or of no named type (`new()`), `this` passed on, `base`, a name
// the server cannot resolve or place. A private field of the guarded class the code reads is written only by the code
// read (round 13: a member the entry points do not run could set a flag they read). The guarded state is a private field
// or a property with no setter (round 13, SOL-58: a mapper such as AutoMapper writes a private setter by reflection); the
// guarded class is not partial and has no virtual, abstract or override member (round 12, R12-1: a subclass or another
// part in another file ran code the check never read), its entry points' parameters are of a plain type (a primitive
// type, a string, an enum, DateTime, DateTimeOffset, Guid or TimeSpan: round 12, SOL-48 and C12-4), and none of its
// members is named nameof (round 12, C12-2: `nameof(x)` then calls it; the reader skips only the operator, as the
// server classifies it). `lsp` is the started server, `legend` its semantic tokens legend, `entries` the entry points.
// [{ line, name, file }] (`file` a checkout path, when the place is in another file than `file`).
export async function csharpReads(lsp, { root, file, symbols, legend, entries = [], area = null, reached = new Set() }) {
  const files = new Map();
  const open = async (abs) => {
    if (!files.has(abs)) files.set(abs, await fileContext(lsp, abs, legend));
    return files.get(abs);
  };
  const main = await open(path.join(root, file));
  // An empty answer is no answer (council round 12, SOL-46 and C12-1: a file the server holds in no project has none).
  if (!main.tokens?.length) return [{ line: 1, name: 'the language server gives no semantic tokens of the file, so its reads cannot be judged' }];
  const guarded = main.tree.filter((s) => CLASS_KINDS.has(s.kind) && s.children.some((c) => STATE_KINDS.has(c.kind) && symbols.has(c.bare)));
  if (!guarded.length) return [{ line: 1, name: `no class of the file declares ${[...symbols].join(', ')}, as the language server reads it` }];
  const out = [];
  const rel = (abs) => checkoutPath(root, abs);
  const say = (f, at, name) => out.push({ line: lineOf(f.text, at), name, ...(f === main ? {} : { file: rel(f.abs) }) });
  for (const s of guarded) for (const p of [...guardedShape(main, s, entries), ...stateShape(main, s, symbols)]) say(main, p.at, p.name);
  const work = [];
  // Each file of code read but the guarded class's own: { line, chain } where the code first reached it (council round
  // 14, SOL-59: it must be in the rule's area).
  const reach = new Map();
  const read = { main, root, symbols, guarded, fields: new Map(), open };
  read.reach = (abs, line, chain) => {
    if (abs !== main.abs && !reach.has(abs)) reach.set(abs, { line, chain });
  };
  // `own`: whether the code runs on the guarded object (its entry points and what they call on `this`), not on an
  // object it constructs (council round 14, acceptance A: a base class's state is the order's, set by code the entry
  // points need not run).
  const add = (f, symbol, chain, own) => {
    if (!symbol || f.read.some(([a, b]) => a === symbol.range[0] && b === symbol.range[1])) return;
    f.read.push(symbol.range);
    work.push({ f, range: symbol.range, chain, own });
  };
  read.add = add;
  // `place` is in a file of the app (appFile).
  read.follow = async (place, kinds, chain, { constructed = false, own = false } = {}) => {
    const f = place.file === main.abs ? main : await open(place.file);
    if (!f.tokens?.length) return 'code of the app whose semantic tokens the language server does not give';
    const symbol = innermost(f.tree, f.at(place.pos), kinds);
    read.reach(f.abs, place.pos.line + 1, [...chain, symbol?.bare ?? '?']);
    for (const part of constructedParts(f, symbol, constructed)) add(f, part, [...chain, symbol?.bare ?? '?'], own);
    return null;
  };
  const named = new Set(entries.map((e) => e.name));
  for (const s of guarded) for (const m of s.children.filter((c) => ENTRY_KINDS.has(c.kind) && (named.has(c.bare) || (c.kind === SYMBOL_KIND.CONSTRUCTOR && named.has(s.bare))))) read.add(main, m, [m.bare], true);
  for (let i = 0; i < work.length; i++) await readWork({ ...read, ...work[i].f, file: work[i].f, chain: work[i].chain, own: work[i].own }, work[i].range, say);
  for (const p of await writtenElsewhere(lsp, read)) say(main, p.at, p.name);
  for (const [abs, { line, chain }] of reach) {
    reached.add(rel(abs));
    if (area && !area.has(rel(abs))) out.push({ line, name: `code the entry points run [reached by ${chain.join(' -> ')}]`, file: rel(abs), rule: areaRule(rel(abs)) });
  }
  return out;
}

// Reads the tokens of `range` in the file of `ctx` (csharpReads' context of one piece of code read), each once: a
// declaration's name, `nameof`'s operand, a preprocessor line and the event's data in a sink's arguments (eventData) read
// nothing; `say(f, at, name)` takes each refusal.
async function readWork(ctx, range, say) {
  const f = ctx.file;
  const inside = (list, at, from = 0) => list.some(([a, b]) => at > a - from && at < b);
  for (const t of f.tokens.filter((x) => x.at >= range[0] && x.at < range[1] && !f.done.has(x.at) && !f.declared.has(x.at) && !inside(f.silent, x.at) && !inside(f.directives, x.at, 1))) {
    f.done.add(t.at);
    if (inside(f.outputs, t.at) && (await eventData(ctx, t))) continue;
    const why = await tokenRead(ctx, t);
    if (why) say(f, t.at, `${t.text} (${why})${ctx.chain.length > 1 ? ` [reached by ${ctx.chain.join(' -> ')}]` : ''}`);
  }
}

// Whether the token `t`, inside a sink's arguments (sinkCall), is the event's data, which goes out and decides nothing:
// `this`, a field or property of the object's own (implicit or on this, not followed: eShop's `Id`, `OrderItems`), and
// the type of the app a `new` constructs (its constructor unread: limit 11). Anything else there is read as anywhere
// else (council round 15, SOL-63: `AddDomainEvent(MoveToPaid())` hid a flag in the transition helper it called).
async function eventData(ctx, t) {
  const before = ctx.code.slice(0, t.at).trimEnd();
  const after = ctx.code.slice(t.at + t.text.length).trimStart();
  if (t.type === 'keyword') return t.text === 'this';
  if (TYPE_TOKENS.has(t.type)) return newTarget(before, after) && appFile(await ctx.definition(t), ctx.root);
  return ['field', 'property'].includes(t.type) && (!/\??\.$/.test(before) || /(?:^|[^\w.])this\s*\??\.$/.test(before));
}

// What a construction of `symbol` runs (`constructed`: whether a construction reached it): the symbol itself (the
// constructor the server resolved), but for a class its fields and auto-properties (their initializers run): Roslyn
// resolves a construction to the class only when the class declares no constructor (council round 14, FU-R14-8).
function constructedParts(f, symbol, constructed) {
  if (!symbol || !CLASS_KINDS.has(symbol.kind) || !constructed) return [symbol];
  return symbol.children.filter((c) => FIELD_KINDS.has(c.kind) && !hasBody(f, c.name));
}

// What the reader knows of a file of the app: its text (and code, comments and literals blanked), its semantic tokens and
// symbols, and what has been read of it.
async function fileContext(lsp, abs, legend) {
  const uri = fileUri(abs);
  const text = fs.readFileSync(abs, 'utf8');
  const code = blanked(text);
  const at = offsets(text);
  const tokens = decodeTokens(await lsp.request('textDocument/semanticTokens/full', { textDocument: { uri } }), legend, at, text);
  const tree = flatSymbols(await lsp.request('textDocument/documentSymbol', { textDocument: { uri } }), at);
  const silent = (tokens ?? []).filter((x) => x.text === 'nameof' && x.type === 'keyword').map((x) => code.indexOf('(', x.at)).filter((o) => o >= 0).map((o) => [o, matching(code, o)]);
  const definition = async (t) => placeOf(await lsp.request('textDocument/definition', { textDocument: { uri }, position: t.pos }));
  // A preprocessor line (`#pragma warning disable`) reads nothing; a `#if` fails on its own (surface.conditional).
  const directives = [...code.matchAll(DIRECTIVE)].map((m) => [m.index, m.index + m[0].length]);
  return { abs, uri, text, code, at, tokens, tree, silent, directives, definition, declared: new Set(tree.map((s) => s.name)), read: [], done: new Set(), outputs: [] };
}

// What the guarded class `cls` is made of that the input rule refuses (csharpReads): partial, or a virtual, abstract
// or override member (council round 13, the owner's simplification: no subclass or other part can change what an entry
// point runs, so the class need not be sealed); a member that memberShape refuses. [{ at, name }].
function guardedShape(f, cls, entries) {
  const head = declarationAt(f, cls.name).head;
  const open = /\bpartial\b/.test(head) ? [{ at: cls.name, name: `${cls.bare} (a partial class: the guarded class is one declaration, so no other part of it in another file runs code the check did not read)` }] : [];
  const overridable = cls.children.filter((m) => FUNCTION_KINDS_CS.has(m.kind) && /\b(?:virtual|abstract|override)\b/.test(declarationAt(f, m.name).head)).map((m) => ({ at: m.name, name: `${m.bare} (a virtual, abstract or override member: a subclass in another file can run another body in its place)` }));
  const named = new Set(entries.map((e) => e.name));
  return [...open, ...overridable, ...cls.children.flatMap((m) => memberShape(f, m, ENTRY_KINDS.has(m.kind) && (named.has(m.bare) || (m.kind === SYMBOL_KIND.CONSTRUCTOR && named.has(cls.bare)))))];
}
// What a member `m` of the guarded class is that the input rule refuses: named nameof; for an entry point (`entry`), a
// parameter of a type that is no plain value.
function memberShape(f, m, entry) {
  const out = m.bare.replace(/^@/, '') === 'nameof' ? [{ at: m.name, name: `${m.bare} (a member named nameof, which turns nameof(...) into a call of it)` }] : [];
  const params = entry ? parameterList(f, m.name).filter((p) => !plainType(f, p.type, p.at)) : [];
  return [...out, ...params.map((p) => ({ at: p.at, name: `${p.name} (a parameter of type ${p.type || 'unknown'} of the entry point ${m.bare}: an entry point takes plain values only, ${PLAIN_WORDS})` }))];
}
// What a guarded member of `cls` is that a library can write without the check seeing it (council round 13, SOL-58:
// AutoMapper's `Map(dto, order)` wrote `Status { get; private set; }` by reflection): it is a private field, or a
// property with no setter and no body (written by the constructor only); neither it nor a property exposing it
// (exposedBy) carries an attribute that has a serializer write it (council round 15, acceptance G: `[JsonInclude]` on
// the private field, an idiom eShop's own IntegrationEvent uses, loaded a cancelled order as paid). [{ at, name }].
function stateShape(f, cls, symbols) {
  const guarded = cls.children.filter((m) => STATE_KINDS.has(m.kind) && symbols.has(m.bare));
  const exposing = new Set(guarded.flatMap((m) => exposedBy(f.text, m.bare)));
  const serialized = cls.children.filter((m) => symbols.has(m.bare) || (m.kind === SYMBOL_KIND.PROPERTY && exposing.has(m.bare))).flatMap((m) => {
    const attribute = SERIALIZED.exec(declarationAt(f, m.name).head)?.[1];
    return attribute ? [{ at: m.name, name: `${m.bare} ([${attribute}] on the guarded state or a property exposing it: a serializer writes the state through it when it loads an object; keep such an attribute off them)` }] : [];
  });
  return [...serialized, ...guarded.flatMap((m) => {
    const { head, tail } = declarationAt(f, m.name);
    if (m.kind === SYMBOL_KIND.FIELD || m.kind === SYMBOL_KIND.CONSTANT) return NOT_PRIVATE.test(head) ? [{ at: m.name, name: `${m.bare} (guarded state that is not private: keep it in a private field, which a mapper such as AutoMapper or a serializer does not write by convention, and expose it by a getter)` }] : [];
    const accessors = tail.trimStart().startsWith('{') ? tail.trimStart().slice(1, matching(tail.trimStart(), 0)) : '';
    if (hasBody(f, m.name)) return [{ at: m.name, name: `${m.bare} (a property with a body is no state: guard the private field it reads)` }];
    return /\b(?:set|init)\b/.test(accessors) ? [{ at: m.name, name: `${m.bare} (guarded state with a setter, which a mapper such as AutoMapper or a serializer writes by reflection: keep it in a private field and expose it by a getter)` }] : [];
  })];
}
// An attribute that has a serializer write the member it marks, private or not (System.Text.Json, Newtonsoft.Json,
// DataContractSerializer, MongoDB, protobuf-net, YamlDotNet): its name.
const SERIALIZED = /(?<=[[,]\s*)(?:[\w.]+\.)?(JsonInclude|JsonProperty|JsonPropertyName|JsonRequired|DataMember|BsonElement|BsonRequired|ProtoMember|YamlMember)(?:Attribute)?\b/;

// The properties a C# file declares whose getter only returns the field `field` (`Status => _status;`, `{ get =>
// _status; }`, `{ get { return this._status; } }`): the names a serializer or an ORM reaches the field by (council round
// 15, C15-EF-NAME: EF Core's HasField maps `CurrentStatus` to `_status`, and a write through `CurrentStatus` writes it).
// [names].
export function exposedBy(text, field) {
  const value = `(?:this\\s*\\.\\s*)?${escapeRe(field)}\\s*;`;
  const getter = new RegExp(`(?<![\\w.@])@?([A-Za-z_]\\w*)\\s*(?:=>\\s*${value}|\\{\\s*get\\s*(?:=>\\s*${value}|\\{\\s*return\\s+${value}\\s*\\})\\s*\\})`, 'g');
  return [...new Set([...blanked(text).matchAll(getter)].map((m) => m[1]))];
}

// A declaration's type, from its head (attributes and modifiers aside; the names before it in a list of several).
function declaredType(f, at) {
  let head = declarationAt(f, at).head.trim().replace(/^(?:\[[^\]]*\]\s*)+/, '');
  for (let m; (m = MODIFIER.exec(head));) head = head.slice(m[0].length);
  return head.replace(/(?:@?\w+\s*(?:=[^,]*)?,\s*)+$/, '').replace(/\s+/g, '').trim();
}
// An access modifier that makes a member visible outside its class; a preprocessor line (`#pragma`, `#if`).
const NOT_PRIVATE = /\b(?:public|protected|internal)\b/;
const DIRECTIVE = /^[ \t]*#.*$/gm;
const MODIFIER = /^(?:public|private|protected|internal|static|readonly|const|volatile|new|required|unsafe|fixed|virtual|override|abstract|sealed|extern|event)\b\s*/;
// The plain values: a primitive type, a string, an enum, and the library's immutable value types (council round 13, the
// owner's simplification: eShop's Order holds a DateTime).
const PRIMITIVE = /^(?:bool|byte|sbyte|short|ushort|int|uint|long|ulong|nint|nuint|char|float|double|decimal|string|(?:global::)?(?:System\.)?(?:Boolean|Byte|SByte|Int16|UInt16|Int32|UInt32|Int64|UInt64|IntPtr|UIntPtr|Char|Single|Double|Decimal|String|DateTime|DateTimeOffset|Guid|TimeSpan))\??$/;
const PLAIN_WORDS = 'a primitive type, a string, an enum, DateTime, DateTimeOffset, Guid or TimeSpan';
// Whether a type (its text, the declaration's name at `at` after it) is a plain value: PRIMITIVE, or an enum (the
// server's token of its last name), nullable or not.
function plainType(f, type, at) {
  if (PRIMITIVE.test(type)) return true;
  const last = /^(?:@?\w+\.)*@?(\w+)\??$/.exec(type)?.[1];
  return Boolean(last) && f.tokens.findLast((x) => x.at < at && x.text.replace(/^@/, '') === last)?.type === 'enum';
}
// An entry point's parameters, from its declaration's list after its name at `at`: [{ name, type, at }].
function parameterList(f, at) {
  const open = f.code.indexOf('(', at);
  if (open < 0) return [];
  const list = f.code.slice(open + 1, matching(f.code, open));
  const out = [];
  let from = open + 1;
  for (const part of topLevel(list, ',')) {
    const m = /^([\s\S]*?)(@?[A-Za-z_]\w*)\s*(?:=[\s\S]*)?$/.exec(part.trim().replace(/^(?:\[[^\]]*\]\s*)+/, ''));
    if (m && m[1].trim()) out.push({ name: m[2], type: m[1].replace(/^(?:ref|out|in|params|this|scoped|readonly)\s+/g, '').replace(/\s+/g, ''), at: from + part.lastIndexOf(m[2]) });
    from += part.length + 1;
  }
  return out;
}

// The kinds of LSP document symbol (lsp-symbols.mjs): a class or a struct; a member whose locals and parameters are its
// own; a member that holds a value (a property, a field, a constant, an event); one an entry point names (a method, a
// constructor); one that runs code a subclass could replace.
const CLASS_KINDS = new Set([SYMBOL_KIND.CLASS, SYMBOL_KIND.STRUCT]);
const MEMBER_KINDS = new Set([SYMBOL_KIND.METHOD, SYMBOL_KIND.PROPERTY, SYMBOL_KIND.FIELD, SYMBOL_KIND.CONSTRUCTOR, SYMBOL_KIND.FUNCTION, SYMBOL_KIND.EVENT, SYMBOL_KIND.OPERATOR]);
const FIELD_KINDS = new Set([SYMBOL_KIND.PROPERTY, SYMBOL_KIND.FIELD, SYMBOL_KIND.CONSTANT, SYMBOL_KIND.EVENT]);
const ENTRY_KINDS = new Set([SYMBOL_KIND.METHOD, SYMBOL_KIND.CONSTRUCTOR]);
const FUNCTION_KINDS_CS = new Set([SYMBOL_KIND.METHOD, SYMBOL_KIND.PROPERTY, SYMBOL_KIND.EVENT, SYMBOL_KIND.OPERATOR]);
// What a construction may read: the constructor it calls (Roslyn lists one as a method of the type's name), or the type.
const CONSTRUCTED_KINDS = new Set([SYMBOL_KIND.CONSTRUCTOR, SYMBOL_KIND.METHOD, ...CLASS_KINDS]);
// The token types of a type's name (a type position, or a static member's receiver), and of what reads nothing.
const TYPE_TOKENS = new Set(['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'delegate', 'recordClass', 'recordStruct', 'module']);
const CONSTANT_TOKENS = new Set(['constant', 'enumMember']);
const NO_READ = new Set(['label', 'string', 'stringVerbatim', 'stringEscapeCharacter', 'number', 'comment', 'operator', 'punctuation', 'controlKeyword', 'excludedCode', 'preprocessorText', 'whitespace', 'text']);
const LITERAL = /^\s*=\s*(?:-?[\d.][\w.]*|true|false|null|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)+')\s*;/;
// The library types whose construction reads nothing: an exception, an empty collection (council round 13: eShop's
// Order makes its List of items in its constructor).
const BUILT = /(?:Exception|^(?:List|Dictionary|HashSet|SortedSet|SortedDictionary|Queue|Stack|LinkedList))$/;

// Why the token `t` reads what the code read may not (csharpReads), or null. `ctx`: the file's context and the reader's.
async function tokenRead(ctx, t) {
  const before = ctx.code.slice(0, t.at).trimEnd();
  const after = ctx.code.slice(t.at + t.text.length).trimStart();
  if (t.type === 'keyword') return keywordRead(t.text, before, after);
  if (TYPE_TOKENS.has(t.type)) return newTarget(before, after) ? constructed(ctx, t) : null;
  if (CONSTANT_TOKENS.has(t.type)) return constantRead(ctx, t);
  if (NO_READ.has(t.type)) return null;
  // A name before `:` in a list: in parentheses, a named argument (`Pay(force: true)`, the callee's parameter) or a
  // tuple element's name, which read nothing of this code; in braces, a property pattern's member (`o is { Force: true
  // }`, `{ A.B: 1 }`), a member of the matched value (council round 12, C12-2's group).
  if (/^(?:\s*\.\s*@?\w+)*\s*:(?!:)/.test(after) && /[(,{]$/.test(before)) {
    if (openBracket(ctx.code, t.at) === '{') return 'a member of a matched value (a property pattern)';
    if (/^:/.test(after)) return null;
  }
  if (t.type === 'parameter' || t.type === 'variable') return local(ctx, t, newTarget(before, after));
  return onValue(ctx, before) ? 'a member of a value: only the private fields of this are read' : memberRead(ctx, t, after);
}

// The innermost bracket open at `at` in C# code: '(', '[' or '{', or null.
function openBracket(code, at) {
  const closes = [];
  for (let i = at - 1; i >= 0; i--) {
    if (')]}'.includes(code[i])) closes.push(code[i]);
    else if ('([{'.includes(code[i]) && !closes.length) return code[i];
    else if ('([{'.includes(code[i])) closes.pop();
  }
  return null;
}

// A constant or an enum member reads a value no caller sets; one of another file of the app is code the rule depends on
// (council round 14, SOL-59: a later edit of it changes what the rule decides), so its file is reached.
async function constantRead(ctx, t) {
  const def = await ctx.definition(t);
  if (appFile(def, ctx.root) && def.file !== ctx.abs) ctx.reach(def.file, def.pos.line + 1, [...ctx.chain, t.text]);
  return null;
}

// Why a member read on no value (implicit, on this, on a type) fails, by what the server says it is.
async function memberRead(ctx, t, after) {
  if (t.type === 'event') return 'an event';
  const def = await ctx.definition(t);
  if (['method', 'extensionMethod', 'function'].includes(t.type) && (await sinkCall(ctx, t, def))) return null;
  if (['method', 'extensionMethod', 'function', 'operatorOverloaded'].includes(t.type)) return called(ctx, def, t.type === 'operatorOverloaded' || /^[(<]/.test(after));
  // A plain write (`Description = "..."`) reads nothing; a property with a body runs its setter, read in turn.
  const written = /^=(?![=>])/.test(after);
  if (t.type === 'field') return written ? null : def?.file === ctx.abs ? fieldRead(ctx, def) : 'a field of another file or of the library';
  if (t.type === 'property') return propertyRead(ctx, def, t, written);
  return `a ${t.type} the input rule cannot place`;
}

// Why a keyword reads what it may not: `this` but before a member, a call (`: this(...)`) or an indexer; `base` but a
// constructor's initializer; `new()` of no named type (but a `where T : new()` constraint).
function keywordRead(word, before, after) {
  if (word === 'this') return /^[.([]/.test(after) ? null : 'this passed on';
  if (word === 'base') return /:$/.test(before) && after.startsWith('(') ? null : 'base';
  return word === 'new' && after.startsWith('(') && !/\bwhere\b[^;{]*[:,]$/.test(before) ? 'a construction of a type the check cannot read' : null;
}

// Whether a name is the type a `new` constructs: `new` before it and its qualifiers (`new Shop.Order(...)`), and no
// member after it.
const newTarget = (before, after) => !/^(?:\.|::)/.test(after) && /(?:^|[^\w])new$/.test(before.replace(/(?:@?\w+\s*(?:<[^<>]*>)?\s*(?:::|\.)\s*)+$/, '').trimEnd());

// Why a parameter or a local fails: declared nowhere the server places (an unresolved name, or a type the project does
// not resolve, constructed: constructed), or outside the member being read.
async function local(ctx, t, made) {
  const def = await ctx.definition(t);
  if (!def) return made ? constructed(ctx, t, null) : 'a name the language server cannot resolve';
  const member = innermost(ctx.tree, t.at, MEMBER_KINDS);
  return member && def.file === ctx.abs && ctx.at(def.pos) >= member.range[0] && ctx.at(def.pos) < member.range[1] ? null : 'a parameter or local of another member';
}

// Whether a member's receiver is a value, from the code before its name: a parameter's, a local's, a call's result (the
// member is that value's), never none, `this`, `base` or a type's name (a keyword type's too: `string.Empty`), whose
// member is judged itself.
function onValue(ctx, before) {
  if (!/\??\.$/.test(before)) return false;
  const r = before.replace(/\??\.$/, '').trimEnd();
  const last = ctx.tokens.findLast((x) => x.at + x.text.length === r.length);
  return !(r.endsWith('>') || (last && (TYPE_TOKENS.has(last.type) || last.type === 'keyword')));
}

// Why a call fails: a method taken as a value; a library function called on a type, on this or by `using static`. A
// method of the app, in any file, joins the code read.
function called(ctx, def, isCall) {
  if (!isCall) return 'a method taken as a value';
  return appFile(def, ctx.root) ? ctx.follow(def, MEMBER_KINDS, ctx.chain, { own: ctx.own }) : 'a library function called on a type';
}

// Whether the call named by the token `t` (its definition `def`) is a write-only sink of the object's own (council
// round 14, C14-EV and SOL-60: eShop's status methods raise each domain event with `AddDomainEvent(new ...)`, which
// appends it to a private List of the base class that the infrastructure reads after the entry point returns): a
// method of the app called on this (a value's member is refused before), whose body only makes a collection field of
// its class when it is null and appends its one parameter to it (eventsSink: it returns nothing, so its call is a
// statement). Nothing the entry points decide can depend on what it appends, so the event's data in its arguments
// (outputs, eventData) is not read; any call there is (council round 15, SOL-63), and any read of the field itself still
// fails (a base class's field, or one of a type that is no plain value).
async function sinkCall(ctx, t, def) {
  const open = ctx.code.indexOf('(', t.at + t.text.length);
  if (!appFile(def, ctx.root) || open < 0 || ctx.code.slice(t.at + t.text.length, open).trim()) return false;
  const f = def.file === ctx.abs ? ctx.file : await ctx.open(def.file);
  if (!f?.tokens?.length || !eventsSink(f, innermost(f.tree, f.at(def.pos), new Set([SYMBOL_KIND.METHOD])))) return false;
  ctx.file.outputs.push([open, matching(ctx.code, open)]);
  return true;
}

// Whether the method `m` (a document symbol of `f`) only appends its one parameter to a field of a List or HashSet of
// its class, making it first when it is null: `_events = _events ?? new List<T>();`, `_events ??= new();`,
// `_events.Add(item);` (eShop's Entity.AddDomainEvent), and nothing else.
function eventsSink(f, m) {
  const params = m ? parameterList(f, m.name) : [];
  const open = m ? f.code.indexOf('{', f.code.indexOf(')', m.name)) : -1;
  if (params.length !== 1 || open < 0 || open >= m.range[1]) return false;
  const statements = topLevel(f.code.slice(open + 1, matching(f.code, open)), ';').map((x) => x.trim()).filter(Boolean);
  const field = /^(?:this\s*\.\s*)?(@?\w+)/.exec(statements[0] ?? '')?.[1];
  const p = params[0].name;
  const name = `(?:this\\s*\\.\\s*)?${field}`;
  const made = new RegExp(`^${name}\\s*(?:\\?\\?=|=\\s*${name}\\s*\\?\\?)\\s*new\\s*(?:${COLLECTION_TYPE})?\\s*\\(\\s*\\)$`);
  const appended = new RegExp(`^${name}\\s*\\??\\.\\s*Add\\s*\\(\\s*${p}\\s*\\)$`);
  if (!field || !statements.every((x) => made.test(x) || appended.test(x)) || !statements.some((x) => appended.test(x))) return false;
  const cls = innermost(f.tree, m.range[0], CLASS_KINDS);
  const decl = cls?.children.find((c) => c.kind === SYMBOL_KIND.FIELD && c.bare === field);
  return Boolean(decl) && COLLECTION.test(declaredType(f, decl.name));
}
// The library collections a sink appends to (not a Dictionary, whose Add throws on a duplicate key and so decides).
const COLLECTION_TYPE = '(?:System\\.Collections\\.Generic\\.)?(?:List|HashSet)\\s*<[^;()]*>';
const COLLECTION = new RegExp(`^${COLLECTION_TYPE}\\??$`);

// Whether the name at `at` in C# code (`this.` before it allowed) begins a statement: after `;`, `{`, `}`, `)`, `else` or
// `=>`, or at the start.
function statementAt(code, at) {
  let before = code.slice(0, at).trimEnd();
  if (before.endsWith('.')) {
    before = before.slice(0, -1).trimEnd();
    if (!/(?:^|[^\w.])this$/.test(before)) return false;
    before = before.slice(0, -4).trimEnd();
  }
  return before === '' || /(?:[;{})]|=>|(?:^|[^\w])else)$/.test(before);
}

// Why a construction fails: a type of the app joins the code read (its constructor, or with none declared the type); of
// the library only an exception or an empty collection.
async function constructed(ctx, t, def = undefined) {
  const place = def === undefined ? await ctx.definition(t) : def;
  if (appFile(place, ctx.root)) return ctx.follow(place, CONSTRUCTED_KINDS, ctx.chain, { constructed: true });
  return BUILT.test(t.text) ? null : 'a library type constructed';
}

// Why a field of the file fails: a static one but readonly holding a literal (a number, a string, a character, true,
// false, null: nothing to change in it); an instance one that is not private (read on this: one read on a value is that
// value's, onValue), or of a type that is no plain value. A private one is read with its declaration, and one of the
// guarded class is written only by the code read (writtenElsewhere).
function fieldRead(ctx, def) {
  const at = ctx.at(def.pos);
  const { head, written } = declarationAt(ctx, at);
  if (/\bconst\b/.test(head)) return null;
  if (/\bstatic\b/.test(head)) return /\breadonly\b/.test(head) && LITERAL.test(written) ? null : 'a static field';
  if (NOT_PRIVATE.test(head)) return 'a field that is not private';
  return instanceState(ctx, at, 'field');
}

// Why a property fails: the guarded state is its own; a property with a body is code, read in turn (in any file of the
// app); an auto-property is a field (private, not static, of a plain type); one of another file is state another
// caller can set (council round 14, acceptance A: a static FeatureFlags.AllowPayingCancelled { get; set; }, or a base
// class's), but a static one with no setter holding a literal.
async function propertyRead(ctx, def, t, written) {
  if (ctx.symbols.has(t.text)) return null;
  if (def?.file !== ctx.abs && !appFile(def, ctx.root)) return 'a property of the library';
  const f = def.file === ctx.abs ? ctx : await ctx.open(def.file);
  const at = f.at(def.pos);
  if (hasBody(f, at)) return ctx.follow(def, new Set([SYMBOL_KIND.PROPERTY]), ctx.chain, { own: ctx.own });
  if (written) return null;
  if (f === ctx) return propertyState(ctx, at);
  ctx.reach(def.file, def.pos.line + 1, [...ctx.chain, t.text]);
  return constantProperty(f, at) ? null : 'an auto-property of another file: state another caller can set';
}
// Why an auto-property of the file read fails: static, not private, or (instanceState) of no plain value or a base
// class's.
function propertyState(ctx, at) {
  const { head } = declarationAt(ctx, at);
  if (/\bstatic\b/.test(head)) return 'a static property';
  return NOT_PRIVATE.test(head) ? 'an auto-property that is not private' : instanceState(ctx, at, 'auto-property');
}
// Whether the auto-property named at `at` is static with a getter only, holding a literal (`static bool On { get; } =
// false;`: nothing to change in it).
function constantProperty(f, at) {
  const { head, tail, written } = declarationAt(f, at);
  return /\bstatic\b/.test(head) && /^\s*\{\s*get\s*;\s*\}/.test(tail) && LITERAL.test(written.replace(/^\s*\{[^}]*\}/, ''));
}
// Why a private instance field or auto-property (its name at `at`) read fails: of a type that is no plain value. Its
// declaration (an initializer) joins the code read; one of the guarded class is kept for writtenElsewhere.
function instanceState(ctx, at, what) {
  const symbol = innermost(ctx.tree, at, FIELD_KINDS);
  if (ctx.own && !ctx.symbols.has(symbol?.bare) && !(ctx.abs === ctx.main.abs && ctx.guarded.some((g) => at >= g.range[0] && at < g.range[1]))) return `a${what === 'field' ? '' : 'n'} ${what} of a base class: the order's state that code the entry points do not run can set`;
  const type = declaredType(ctx, at);
  if (!ctx.symbols.has(symbol?.bare) && !plainType(ctx, type, at)) return `a${what === 'field' ? '' : 'n'} ${what} of type ${type || 'unknown'}: the code the entry points run reads plain values only, ${PLAIN_WORDS}`;
  if (symbol) ctx.add(ctx.file, symbol, ctx.chain);
  if (ctx.abs === ctx.main.abs && symbol && !ctx.symbols.has(symbol.bare) && ctx.guarded.some((g) => at >= g.range[0] && at < g.range[1])) ctx.fields.set(at, symbol);
  return null;
}

// The private fields and auto-properties of the guarded class the code read reads that something else writes (council
// round 13: narrowing the code read to the entry points must not let a member they never run set a flag they read): a
// write the server marks outside the code read and outside the declaration. [{ at, name }].
async function writtenElsewhere(lsp, read) {
  const f = read.main;
  const out = [];
  for (const [at, symbol] of read.fields) {
    const answer = await lsp.request('textDocument/documentHighlight', { textDocument: { uri: f.uri }, position: positionAt(f.text, at) });
    for (const h of Array.isArray(answer) ? answer : []) {
      const where = f.at(h.range.start);
      if (h.kind !== HIGHLIGHT_KIND.write || (where >= symbol.range[0] && where < symbol.range[1]) || f.read.some(([a, b]) => where >= a && where < b)) continue;
      out.push({ at: where, name: `${symbol.bare} (a field the entry points read, written by a member they do not run: another caller can set it)` });
    }
  }
  return out;
}
// Whether the property named at `at` has a body: its accessors' bodies or its expression body (an initializer after the
// accessors is no body).
function hasBody(f, at) {
  const rest = declarationAt(f, at).tail.trimStart();
  return rest.startsWith('=>') || (rest.startsWith('{') && /=>|\{/.test(rest.slice(1, matching(rest, 0))));
}

// A declaration's text around its name at `at`: its head (attributes, modifiers and type, from the previous `;`, `{` or
// `}`) and its tail (what follows the name), comments and literals blanked; `written`, the tail as written.
function declarationAt(f, at) {
  const from = Math.max(...[';', '{', '}'].map((c) => f.code.lastIndexOf(c, at - 1))) + 1;
  const end = at + (/^@?\w+/.exec(f.code.slice(at))?.[0] ?? '').length;
  return { head: f.code.slice(from, at).replace(DIRECTIVE, '').replace(/\s+/g, ' '), tail: f.code.slice(end), written: f.text.slice(end) };
}

// Whether a definition's place (placeOf) is in a file of the app: inside the checkout `root` and on disk (council round 15,
// FU-R15-CC-4: the one test of it; anything else is the library's, or code the reader cannot open).
const appFile = (place, root) => Boolean(place) && isInside(place.file, root) && fs.existsSync(place.file);

// A definition answer's first place: { file, pos } (an LSP position in that file), or null.
function placeOf(answer) {
  const first = Array.isArray(answer) ? answer[0] : answer;
  const target = first?.targetUri ?? first?.uri;
  const range = first?.targetSelectionRange ?? first?.range;
  if (!target || !range || !target.startsWith('file:')) return null;
  return { file: fileURLToPath(target), pos: range.start };
}

// The semantic tokens of a file, decoded: [{ at, pos, text, type }] (`at` an LSP position's offset), or null when the
// server gives none.
function decodeTokens(answer, legend, at, text) {
  const data = answer?.data;
  if (!Array.isArray(data) || !legend?.tokenTypes) return null;
  const out = [];
  let line = 0;
  let char = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    line += data[i];
    char = data[i] ? data[i + 1] : char + data[i + 1];
    const pos = { line, character: char };
    out.push({ at: at(pos), pos, text: text.slice(at(pos), at(pos) + data[i + 2]), type: legend.tokenTypes[data[i + 3]] });
  }
  return out;
}

