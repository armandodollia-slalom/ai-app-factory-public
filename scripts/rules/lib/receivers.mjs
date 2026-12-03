// The writes a language server cannot place (a computed key, reflection), judged by their receiver (council round 2, the
// owner's ruling on FU2), in the packs whose languages enforce the types it is judged by (Go, Java, C#). Such a write
// names no field, so it is searched for in every file of the server's languages; it fails the surface check only when
// its receiver could be the guarded state: the receiver's type is, or contains, a type that declares a guarded field, or
// it has no type the check can read (any, unknown, untyped: failing closed). A write to a receiver of an unrelated known
// type passes. TypeScript, JavaScript and Python enforce no type, so their writes are refused by name instead, never by a
// receiver (reflective.mjs, the owner's ruling in round 5).
//
// Each pack's `surface.deny` entries (`packs/<id>/rules.json`) say which writes have a receiver: a pattern alone always
// fails (Rust's unsafe code, C#'s dynamic: nothing there has a type to read); { pattern, receiver: true } is judged by
// its receiver: the pattern's `receiver` group, typed by the language server's hover, and the types it contains are
// followed through the repository's own type declarations (documentSymbol). A pattern reads the code without its
// comments and, in the C-family and Python packs (loads.mjs withoutLiterals), its string literals (a log message saying
// "dynamic pricing" is no `dynamic`: council round 16, acceptance H), but one marked `strings: true`, which names the
// member it writes in a string (EF Core's `Property("_status")`). Where a cast can lie about a type (Java's erased
// generics), in a file that casts (`surface.casts`) no receiver's type is trusted; C#, which checks each cast when it
// runs, names none (council round 15, SOL-64c). `{member}` in a pattern is the guarded state's names (guardedNames: an
// ORM's write of one names the member it maps, such as EF Core's `SetProperty(o => o.Status, ...)`), and `{<part>}` one
// of the pack's `surface.parts`, the pieces its patterns share.
import fs from 'node:fs';
import path from 'node:path';
import { fileUri as uri } from '../../pipeline/lib/util.mjs';
import { readCode, readSource, respelled, toolingTs, withoutLiterals } from './loads.mjs';
import { ParseError } from './parsed.mjs';
import { reflectiveRefs, refProblem } from './reflective.mjs';
import { exposedBy } from './entries.mjs';
import { TYPE_KINDS, bareName, flatSymbols, offsets } from './lsp-symbols.mjs';

// A type name that says the receiver has no type the check can read.
const UNTYPED = new Set(['Any', 'Unknown', 'any', 'unknown', 'object', 'Object', 'dynamic', 'interface']);

// The problems of `files` against the pack's deny entries: one per write that could reach the guarded state.
// `outside`: the files only projects outside the ones the language server loaded compile, when it loaded only the rule's
// projects and what they reference (surface.mjs ruleScope), else none. Those projects cannot name the guarded type, so a
// write there judged by its receiver passes (council round 15, SOL-64: eShop's Catalog.API updates its own entity); every
// other entry fails there as anywhere.
export async function deniedWrites(config, { files, pack, state, lsp, tooling, allowed = [], outside = new Set() }) {
  const entries = denyEntries(config, pack, state);
  const casts = pack?.rules?.surface?.casts ? new RegExp(pack.rules.surface.casts) : null;
  let judge = null;
  const judgeOf = () => (judge ??= lspJudge(config, { files, state, lsp }));
  const out = [];
  const ts = pack?.rules?.comments === 'typescript' ? toolingTs(tooling) : null;
  for (const rel of files) {
    // The file without its comments (a comment cannot split a pattern), each match placed back where it is written; an
    // entry that reads no string (`strings`) reads it without its literals too.
    const withStrings = readCode(config.root, rel, pack, ts);
    const codeOnly = withoutLiterals(withStrings, pack?.rules?.comments);
    const view = (entry) => (entry.strings ? withStrings : codeOnly);
    for (const entry of entries.filter((e) => !e.receiver || !outside.has(rel))) {
      const f = view(entry);
      for (const m of f.code.matchAll(new RegExp(entry.pattern, 'gd'))) {
        let why = 'no typed receiver';
        if (entry.receiver && casts?.test(f.code)) why = 'the file casts a type, so no receiver\'s type in it is trusted';
        else if (entry.receiver) why = await judgeOf()(rel, f.text, matchIn(f, m));
        if (why === null) continue;
        out.push(`cannot follow a write the language server cannot place on line ${f.line(m.index)} of ${rel}: ${f.lineText(m.index)} (${why}; failing closed)`);
      }
    }
    for (const entry of entries) {
      const spelt = respelled(view(entry), entry.pattern);
      if (spelt) out.push(`cannot follow a write spelled with an escape or a compatibility character in ${rel}: the compiler reads ${JSON.stringify(spelt)} (failing closed)`);
    }
  }
  return [...out, ...(await resolvedWrites(config, { files, pack, ts, state, allowed, judgeOf }))];
}

// The pack's deny entries ({ pattern, receiver }), each pattern with its `{<part>}`s (`surface.parts`) and then its
// `{member}` (guardedNames, read only when a pattern names it) filled in.
function denyEntries(config, pack, state) {
  const parts = Object.entries(pack?.rules?.surface?.parts ?? {});
  const written = (pack?.rules?.surface?.deny ?? []).map((e) => (typeof e === 'string' ? { pattern: e } : e)).map((e) => ({ ...e, pattern: parts.reduce((p, [name, part]) => p.replaceAll(`{${name}}`, part), e.pattern) }));
  const members = written.some((e) => e.pattern.includes('{member}')) ? guardedNames(config.root, state).join('|') : '';
  return written.map((e) => ({ ...e, pattern: e.pattern.replaceAll('{member}', members) }));
}

// The names the guarded state is written by: each symbol; for a backing field (`_status`, `m_status`) the property it
// serves by the usual naming convention (`status`, `Status`: council round 14, R14-CC-2 and C14-EF, EF Core maps a
// private field to the property of that name and writes it through the property's name); and any property of its file
// whose getter only returns it, whatever its name (entries.mjs exposedBy: council round 15, C15-EF-NAME, EF Core's
// HasField maps it).
export function guardedNames(root, state) {
  const names = state.flatMap(({ file, symbol }) => {
    const bare = String(symbol).replace(/^(?:_|m_)/, '');
    return [symbol, bare, bare.charAt(0).toLowerCase() + bare.slice(1), bare.charAt(0).toUpperCase() + bare.slice(1), ...exposedBy(fs.readFileSync(path.join(root, file), 'utf8'), symbol)];
  });
  return [...new Set(names.filter((n) => /^[A-Za-z_]\w*$/.test(n)))];
}

// The reflective writes the language resolves (reflective.mjs, council round 3, R3-4), each judged by its receiver; one
// not called on a plain receiver, or that its parser cannot read, fails closed.
async function resolvedWrites(config, { files, pack, ts, state, allowed, judgeOf }) {
  let refs;
  try {
    refs = reflectiveRefs(config, { files, pack, ts, state, allowed });
  } catch (error) {
    if (error instanceof ParseError) return [`cannot resolve the writes of ${files.length} file(s): ${error.message}`];
    throw error;
  }
  const out = [];
  for (const ref of refs) {
    const text = readSource(path.join(config.root, ref.rel));
    // The judges read the receiver at its own place (the TypeScript judge walks up from there to the call).
    const at = ref.receiver && offsets(text)({ line: ref.receiver.line - 1, character: ref.receiver.col });
    const why = ref.why ?? (ref.receiver ? await judgeOf()(ref.rel, text, { index: at, receiver: { name: ref.receiver.name.split('.').pop(), offset: at } }) : 'it is not called on a receiver the check can read');
    if (why !== null) out.push(refProblem(config.root, ref, `a reflective write (${ref.name})`, why));
  }
  return out;
}

// A match in a file's code (without comments) as the judges read it: its index in the file as written, and its receiver
// (`receiver` group): the expression and the offset of its last name, in the file as written.
function matchIn(f, m) {
  const g = m.indices.groups?.receiver;
  if (!g) return { index: f.at(m.index), receiver: null };
  const expr = f.code.slice(g[0], g[1]);
  const name = expr.split('.').pop();
  return { index: f.at(m.index), receiver: { name, offset: f.at(g[0] + expr.lastIndexOf(name)) } };
}

// The language server judge: the pattern's `receiver` group, typed by the server's hover; the types named there are
// followed through the repository's type declarations (each type's whole declaration, from documentSymbol) to the
// guarded ones: the types that declare a guarded field.
function lspJudge(config, { files, state, lsp }) {
  let ready = null;
  const prepare = async () => {
    const bodies = new Map();
    const types = [];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(config.root, rel), 'utf8');
      for (const t of flatSymbols(await lsp.request('textDocument/documentSymbol', { textDocument: { uri: uri(path.join(config.root, rel)) } }), offsets(text)).filter((x) => TYPE_KINDS.has(x.kind))) {
        bodies.set(t.bare, [...(bodies.get(t.bare) ?? []), text.slice(...t.range)]);
        types.push({ rel, name: t.bare, range: t.range });
      }
    }
    // A guarded type declares a guarded field: its declaration holds the field's name.
    const guarded = new Set();
    let unplaced = false;
    for (const { file, symbol } of state) {
      const at = [...fs.readFileSync(path.join(config.root, file), 'utf8').matchAll(new RegExp(`\\b${symbol}\\b`, 'g'))].map((m) => m.index);
      const owners = types.filter((t) => t.rel === file && at.some((o) => t.range[0] <= o && o < t.range[1]));
      if (!owners.length) unplaced = true;
      for (const t of owners) guarded.add(t.name);
    }
    return { bodies, guarded, unplaced };
  };
  const names = (text) => text.match(/[A-Za-z_]\w*/g) ?? [];
  return async (rel, text, m) => {
    ready ??= await prepare();
    if (ready.unplaced) return 'a guarded field is declared in no type the language server names';
    if (!m.receiver) return 'no receiver the check can read';
    const { name, offset } = m.receiver;
    const before = text.slice(0, offset).split('\n');
    const hover = await lsp.request('textDocument/hover', { textDocument: { uri: uri(path.join(config.root, rel)) }, position: { line: before.length - 1, character: before.at(-1).length } });
    const type = hoverType(hover, name);
    if (!type || !names(type).length) return `its receiver ${name} has no type the language server reports`;
    if (names(type).some((n) => UNTYPED.has(n))) return `its receiver ${name} is ${type}, which is not a known type`;
    // The types `type` names and, through their declarations, every type they hold.
    const seen = new Set();
    const queue = names(type);
    while (queue.length) {
      const n = queue.shift();
      if (ready.guarded.has(n)) return `its receiver ${name} is ${type}, which ${n === bareName(type) ? 'declares' : 'can hold'} the guarded state`;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const body of ready.bodies.get(n) ?? []) queue.push(...names(body));
    }
    return null;
  };
}

// The type a hover answer gives `name`: its first code line without the kind (`(parameter)`, `var`) and the name.
function hoverType(hover, name) {
  const c = hover?.contents;
  const raw = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.value ?? x).join('\n') : (c?.value ?? '');
  const code = /```[\w-]*\n([\s\S]*?)```/.exec(raw)?.[1] ?? raw;
  const line = code.split('\n').find((l) => l.trim()) ?? '';
  return line.replace(/^\s*\([\w ]+\)\s*/, '').replace(/^\s*(?:var|let|const|field|param)\s+/, '').replace(new RegExp(`(?<![\\w.])${name}\\b\\s*:?`), '').trim();
}
