#!/usr/bin/env node
// A fake language server for the surface check's tests where a pack's real server is not installed (jdtls, and the
// native gate suites): stdio LSP, enough for the check. The references of a word are its whole-word occurrences in every
// opened document; an occurrence is a write when an assignment follows it (`=`, `+=`, ...; not `==`), else a read.
// FAKE_LSP=down: it exits at once, saying why on stderr (a server that does not start). FAKE_LSP=silent: no reference resolves.
// FAKE_LSP=loading: it reports, as rust-analyzer does, that it is still loading the project, and never finishes.
// FAKE_LSP=mute: it answers `initialize` and no request after it (a server that hangs on a request).
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

if (process.env.FAKE_LSP === 'down') {
  process.stderr.write('fake-lsp: no project to load\n');
  process.exit(3);
}
const docs = new Map();
const text = (uri) => docs.get(uri) ?? (fs.existsSync(fileURLToPath(uri)) ? fs.readFileSync(fileURLToPath(uri), 'utf8') : '');
const WRITE = /^\s*(?:[-+*/%|&^]?=(?!=))/;
const wordAt = (uri, { line, character }) => {
  const l = text(uri).split('\n')[line] ?? '';
  const left = /[\w$]*$/.exec(l.slice(0, character))[0];
  const right = /^[\w$]*/.exec(l.slice(character))[0];
  return left + right;
};
const occurrences = (uri, word) => {
  const out = [];
  text(uri).split('\n').forEach((l, line) => {
    for (const m of l.matchAll(new RegExp(`(?<![\\w$])${word}(?![\\w$])`, 'g'))) out.push({ uri, line, character: m.index, write: WRITE.test(l.slice(m.index + word.length)) });
  });
  return out;
};
const types = (uri) => {
  const lines = text(uri).split('\n');
  const out = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)(?:(?:public|private|protected|static|final|abstract|export|sealed)\s+)*(?:class|struct|interface)\s+(\w+)|^(\s*)type\s+(\w+)\s+struct\b/.exec(l);
    if (!m) return;
    const indent = (m[1] ?? m[3] ?? '').length;
    const name = m[2] ?? m[4];
    let end = i;
    if (/:\s*$/.test(l)) {
      for (let j = i + 1; j < lines.length && !(lines[j].trim() && lines[j].length - lines[j].trimStart().length <= indent); j++) end = j;
    } else {
      let depth = 0;
      let opened = false;
      for (let j = i; j < lines.length && !(opened && depth <= 0); j++) {
        for (const ch of lines[j]) {
          if (ch === '{') {
            depth += 1;
            opened = true;
          } else if (ch === '}') depth -= 1;
        }
        end = j;
      }
    }
    const at = l.indexOf(name, l.search(/class|struct|interface|type/));
    out.push({ name, kind: 5, range: { start: { line: i, character: 0 }, end: { line: end, character: lines[end].length } }, selectionRange: { start: { line: i, character: at }, end: { line: i, character: at + name.length } }, children: [] });
  });
  return out;
};
const range = (o, word) => ({ start: { line: o.line, character: o.character }, end: { line: o.line, character: o.character + word.length } });

const answer = {
  initialize: () => ({ capabilities: { referencesProvider: true, documentHighlightProvider: true, documentSymbolProvider: true, callHierarchyProvider: true, hoverProvider: true } }),
  'textDocument/references': ({ textDocument, position }) => {
    if (process.env.FAKE_LSP === 'silent') return [];
    const word = wordAt(textDocument.uri, position);
    return word ? [...docs.keys()].flatMap((uri) => occurrences(uri, word).map((o) => ({ uri, range: range(o, word) }))) : [];
  },
  'textDocument/documentHighlight': ({ textDocument, position }) => {
    const word = wordAt(textDocument.uri, position);
    return occurrences(textDocument.uri, word).map((o) => ({ range: range(o, word), kind: o.write ? 3 : 2 }));
  },
  // The types of the document (a class, struct or interface, by braces or a Python block), without their members.
  'textDocument/documentSymbol': ({ textDocument }) => types(textDocument.uri),
  // The declared type of the word: a Python annotation (`name: Type`, its brackets kept), a Go parameter or field
  // (`name Type`, `name *Type`), or a C-like declaration (`Type name`); none, else.
  'textDocument/hover': ({ textDocument, position }) => {
    const word = wordAt(textDocument.uri, position);
    const t = text(textDocument.uri);
    const annotated = word && new RegExp(`(?<![\\w$."'])${word}\\s*:\\s*([A-Za-z_][\\w.]*(?:\\[[^\\]]*\\])?)`).exec(t);
    const goParam = word && textDocument.uri.endsWith('.go') && new RegExp(`[(,]\\s*${word}\\s+(\\*?[A-Za-z_][\\w.]*)\\s*[,)]`).exec(t);
    const declared = word && [...t.matchAll(new RegExp(`([A-Za-z_][\\w.<>\\[\\]]*)\\s+${word}\\s*[=;,)]`, 'g'))].find((m) => !['return', 'new', 'throw', 'else', 'case', 'var', 'const', 'let'].includes(m[1]));
    // A Go variable's type from its initial value: a composite literal (`map[string]int{}`, `&T{}`) or an integer.
    const goValue = word && textDocument.uri.endsWith('.go') && new RegExp(`\\b${word}\\s*:?=\\s*(&?(?:map\\[[^\\]]*\\])?[A-Za-z_][\\w.]*(?=\\{)|\\d+\\b)`).exec(t);
    const goType = goValue && (/^\d/.test(goValue[1]) ? 'int' : goValue[1].replace(/^&/, '*'));
    const type = annotated?.[1].trim() ?? (goParam || null)?.[1] ?? (goType || null) ?? declared?.[1];
    return type ? { contents: { kind: 'markdown', value: `\`\`\`\n(variable) ${word}: ${type}\n\`\`\`` } } : null;
  },
  'textDocument/prepareCallHierarchy': () => [],
  'callHierarchy/incomingCalls': () => [],
  shutdown: () => null,
};

let buffer = Buffer.alloc(0);
const send = (m) => {
  const body = Buffer.from(JSON.stringify(m));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n');
    if (head < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())?.[1]);
    if (buffer.length < head + 4 + length) return;
    const msg = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
    buffer = buffer.subarray(head + 4 + length);
    if (msg.method === 'textDocument/didOpen') docs.set(msg.params.textDocument.uri, msg.params.textDocument.text);
    if (msg.method === 'exit') process.exit(0);
    if (msg.id !== undefined && process.env.FAKE_LSP === 'mute' && msg.method !== 'initialize') continue;
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: answer[msg.method]?.(msg.params) ?? null });
    if (msg.method === 'initialized' && process.env.FAKE_LSP === 'loading') send({ jsonrpc: '2.0', method: 'experimental/serverStatus', params: { health: 'ok', quiescent: false } });
  }
});
