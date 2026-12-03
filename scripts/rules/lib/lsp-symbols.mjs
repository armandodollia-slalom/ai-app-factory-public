// What the surface check's readers share of a language server's answers (council round 12, FU-R12-2: the C# reader, the
// surface check and the receiver judge each had a copy, and two of them disagreed on what a piece of state is): the LSP
// SymbolKind numbers by name and the sets the readers use, a symbol's bare name, a position as an offset into a file's
// text, and document symbols as one flat list with the innermost symbol around a place.

export const SYMBOL_KIND = Object.freeze({ CLASS: 5, METHOD: 6, PROPERTY: 7, FIELD: 8, CONSTRUCTOR: 9, ENUM: 10, INTERFACE: 11, FUNCTION: 12, VARIABLE: 13, CONSTANT: 14, STRUCT: 23, EVENT: 24, OPERATOR: 25 });
const K = SYMBOL_KIND;
// A piece of state (a property, a field, a variable, a constant); a function (a method, a constructor, a function); a
// type that can declare a field (a class, an enum, an interface, a struct).
export const STATE_KINDS = new Set([K.PROPERTY, K.FIELD, K.VARIABLE, K.CONSTANT]);
export const FUNCTION_KINDS = new Set([K.METHOD, K.CONSTRUCTOR, K.FUNCTION]);
export const TYPE_KINDS = new Set([K.CLASS, K.ENUM, K.INTERFACE, K.STRUCT]);

// The kinds of a document highlight (LSP DocumentHighlightKind): what the surface check and the C# reader classify a
// reference by.
export const HIGHLIGHT_KIND = Object.freeze({ text: 1, read: 2, write: 3 });

// A symbol's own name as servers give it with more around it (Roslyn: `Order.Pay()`, `Pay() : void`, `Status : Status`,
// `List<T>`): `Pay`, `Status`, `List`.
export const bareName = (name) => String(name).trim().replace(/\s*[(:<].*$/s, '').split('.').pop();

// The offset in `text` of an LSP position (UTF-16 characters, as JavaScript strings count them): (pos) => offset.
export function offsets(text) {
  const starts = [0, ...[...text.matchAll(/\n/g)].map((m) => m.index + 1)];
  return (pos) => starts[pos.line] + pos.character;
}

// The LSP position of the offset `at` in `text` (the inverse of offsets).
export function positionAt(text, at) {
  const before = text.slice(0, at);
  return { line: before.split('\n').length - 1, character: at - (before.lastIndexOf('\n') + 1) };
}

// A documentSymbol answer (hierarchical, or flat SymbolInformation), flat: [{ symbol, kind, bare, range: [start, end),
// name: the offset of its name, children }], offsets by `at` (offsets above).
export function flatSymbols(answer, at) {
  const out = [];
  const walk = (list) => (Array.isArray(list) ? list : []).map((s) => {
    const range = s.range ?? s.location?.range;
    const node = { symbol: s, kind: s.kind, bare: bareName(s.name), range: [at(range.start), at(range.end)], name: at((s.selectionRange ?? range).start) };
    out.push(node);
    node.children = walk(s.children);
    return node;
  });
  walk(answer);
  return out;
}

// The innermost symbol of `kinds` holding the offset `at` in a flat list, or null.
export const innermost = (flat, at, kinds) => flat.filter((s) => kinds.has(s.kind) && at >= s.range[0] && at < s.range[1]).sort((a, b) => (a.range[1] - a.range[0]) - (b.range[1] - b.range[0]))[0] ?? null;
