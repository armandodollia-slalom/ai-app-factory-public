// The surface check of a rule proved on a model (spike GEN-20 prerequisite; GEN-26, GEN-29): every function that writes
// the rule's state is reached only through the entry points the rule's adapter calls, so a writer the differential
// test never runs cannot change what the rule is about. It asks the pack's own language server (`packs/<id>/lsp.json`,
// over stdio): the references of each piece of state, which of them write it, the function each writer is in, and that
// function's callers, through any number of calls and files. It fails closed: a language server that does not start or
// answer, a writer it cannot place or whose calls it cannot resolve, and a writer reached from anything but an entry
// point each fail the check and name the place.
//
// The adapter's `surface.json`: { "state": [{ "file": "src/order.mjs", "symbol": "#status" }], "entryPoints": ["pay()",
// "get status()", ...] } (each entry point with its exact parameter list, in the grammar of entries.mjs)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packById, repoFiles } from '../../factory/lib/detect.mjs';
import { lspStateDir } from '../../pipeline/lib/search-calls.mjs';
import { ADAPTER, areaFiles, storePath } from './store.mjs';
import { STATE_FILE, stateEntries } from './kernels.mjs';
import { packTooling } from './toolchain.mjs';
import { trustedLsp } from './trusted.mjs';
import { checkoutPath, escapeRe, fileUri as uri, isInside, realPath } from '../../pipeline/lib/util.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { deniedWrites } from './receivers.mjs';
import { MUTATING, writeTarget } from './ts-writes.mjs';
import { entryRules, reflectiveRefs, refProblem } from './reflective.mjs';
import { INPUT_RULE, csharpOwnWrite, csharpReads, csharpSignatures, entryKinds } from './entries.mjs';
import { readCode, respelled, toolingTs, tsLoads } from './loads.mjs';
import { gateSandbox, stepRoot } from './sandbox.mjs';
import { tsCompilerOptions } from './ts-options.mjs';
import { parseOptions, pythonFacts } from './parsed.mjs';
import { compileSetProblems, evaluationArgs, msbuildFiles, programsApart } from './projects.mjs';
import { uncheckedLanguages } from './approach.mjs';
import { lockedPackages, packageOf } from './npm-lock.mjs';
import { FUNCTION_KINDS, HIGHLIGHT_KIND, STATE_KINDS, bareName, flatSymbols, innermost, offsets } from './lsp-symbols.mjs';

export class SurfaceError extends Error {}

// A minimal JSON-RPC client of a language server on stdio.
// A server's own report that it has loaded the project: rust-analyzer's `experimental/serverStatus` (quiescent), jdtls's
// `language/status` (ServiceReady). Until one says ready, its answers may cover only part of the project.
const READY = { 'experimental/serverStatus': (p) => p?.quiescent === true, 'language/status': (p) => p?.type === 'ServiceReady' };
function loadStatus() {
  let seen = false;
  let ready = false;
  return {
    note: (msg) => {
      if (!READY[msg.method]) return;
      seen = true;
      ready ||= READY[msg.method](msg.params);
    },
    // Waits until a server that reports its loading says it is ready (one that reports nothing in `graceMs` answers as
    // loaded); one that does not finish loading in `timeoutSec` fails the check.
    async loaded(timeoutSec, graceMs = 3000) {
      const start = Date.now();
      while (!ready) {
        if (!seen && Date.now() - start > graceMs) return;
        if (Date.now() - start > timeoutSec * 1000) throw new SurfaceError(`the language server did not finish loading the project within ${timeoutSec} s`);
        await new Promise((r) => setTimeout(r, 250));
      }
    },
  };
}

// The language server's client. `env` is the server's whole environment (the gate's sandbox gives it: never the gate's).
// A server that exits says why in its own error output, whose last lines go into the failure (council round 16: a
// server that failed in CI said only `exited 1`).
function client(cmd, args, root, timeoutMs, env) {
  const status = loadStatus();
  const child = spawn(cmd, args, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], env });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
  const said = () => stderr.trim().split('\n').slice(-6).join(' | ').slice(-800);
  let buffer = Buffer.alloc(0);
  let next = 1;
  const pending = new Map();
  let dead = null;
  const die = (error) => {
    dead ??= error;
    for (const [, p] of pending) p.reject(dead);
    pending.clear();
  };
  child.on('error', die);
  // Its exit fails every request, once its error output has been read to the end (or half a second on).
  child.on('exit', (code) => {
    const exited = () => die(new Error(`exited ${code}${said() ? ` (its error output: ${said()})` : ''}`));
    if (child.stderr.readableEnded) return exited();
    child.stderr.once('end', exited);
    setTimeout(exited, 500).unref();
  });
  // A server that exits while a request is written fails its writes (EPIPE): that is the server's failure, reported by
  // its exit, never an uncaught error (SOL-14, round 2); a request it never answers times out.
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const head = buffer.indexOf('\r\n\r\n');
      if (head < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())?.[1]);
      if (buffer.length < head + 4 + length) return;
      const msg = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
      buffer = buffer.subarray(head + 4 + length);
      if (msg.id !== undefined && pending.has(msg.id) && msg.method === undefined) {
        pending.get(msg.id)[msg.error ? 'reject' : 'resolve'](msg.error ? new Error(msg.error.message) : msg.result);
        pending.delete(msg.id);
      } else if (msg.id !== undefined && msg.method) send({ jsonrpc: '2.0', id: msg.id, result: null });
      else if (msg.method) status.note(msg);
    }
  });
  const send = (m) => {
    if (dead || child.stdin.destroyed) return;
    const body = Buffer.from(JSON.stringify(m));
    child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin.write(body);
  };
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const id = next++;
      const timer = setTimeout(() => (pending.delete(id), reject(new Error(`${method} timed out`))), timeoutMs);
      pending.set(id, { resolve: (v) => (clearTimeout(timer), resolve(v)), reject: (e) => (clearTimeout(timer), reject(e)) });
      send({ jsonrpc: '2.0', id, method, params });
    });
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const stop = () => {
    die(new Error('stopped'));
    child.stdin.destroy();
    child.kill();
  };
  return { request, notify, status, stop };
}

// The LSP language id of a file the server is told about: JavaScript files are not TypeScript to the server.
const LANGUAGE_IDS = { '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact', '.cs': 'csharp' };
const fromUri = (u) => fileURLToPath(u);
const inside = (range, pos) => (range.start.line < pos.line || (range.start.line === pos.line && range.start.character <= pos.character)) && (pos.line < range.end.line || (pos.line === range.end.line && pos.character <= range.end.character));
// Which references write the state, by the pack's classifier (`packs/<id>/rules.json` `surface.writes`), each failing
// closed: what it cannot classify counts as a write, so its function must be reached through the entry points.
//   highlight    the language server's own read/write kind (LSP DocumentHighlightKind; Roslyn marks writes), plus a
//                mutating method call on the value, across any number of lines
//   typescript   the TypeScript compiler's syntax tree of the file (typescript-language-server marks every occurrence a
//                read): an assignment target at any depth (=, compound, ++/--, delete, destructuring, for-in/of), or the
//                receiver of a mutating method call
//   python       highlight, but a name a `from ... import` names is a read (council round 8, R8-2: pyright marks it a
//                write; the import binds a name of the importing file and changes nothing in the imported one), placed by
//                Python's own parse
const MUTATES = new RegExp(`^\\s*(\\?\\.)?\\.\\s*(${MUTATING.join('|')})\\s*\\(`);
// A write through the value: an assignment (or ++/--) to one of its members or elements, at any depth (SOL-05, round 2:
// `order.Items[0] = x`, `order.Address.City = y`).
const NESTED_WRITE = /^\s*(?:(?:\?\.|\.)\s*\w+|\[[^\]]*\])+\s*(?:(?:[-+*/%&|^]|<<|>>>?|\?\?|\*\*|&&|\|\|)?=(?![=>])|\+\+|--)/;

const CLASSIFIERS = {
  highlight: () => async (lsp, ref) => {
    const highlights = await lsp.request('textDocument/documentHighlight', { textDocument: { uri: ref.uri }, position: ref.range.start });
    const at = (Array.isArray(highlights) ? highlights : []).find((h) => h.range.start.line === ref.range.start.line && h.range.start.character === ref.range.start.character);
    if (at?.kind !== HIGHLIGHT_KIND.read) return true;
    const after = fs.readFileSync(fromUri(ref.uri), 'utf8').split('\n').slice(ref.range.end.line);
    after[0] = after[0].slice(ref.range.end.character);
    const rest = after.join('\n');
    return MUTATES.test(rest) || NESTED_WRITE.test(rest);
  },
  python: ({ config }) => {
    const highlight = CLASSIFIERS.highlight();
    const bindings = new Map();
    const bound = (file) => bindings.get(file) ?? bindings.set(file, new Set((pythonFacts([file], parseOptions(config))[0].bindings ?? []).map(([l, c]) => `${l - 1}:${c}`))).get(file);
    return async (lsp, ref) => !bound(fromUri(ref.uri)).has(`${ref.range.start.line}:${ref.range.start.character}`) && highlight(lsp, ref);
  },
  typescript: ({ tooling }) => {
    let ts;
    try {
      ts = toolingTs(tooling);
    } catch (error) {
      throw new SurfaceError(error.message);
    }
    const files = new Map();
    const source = (file) => files.get(file) ?? files.set(file, ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)).get(file);
    const deepest = (sf, node, offset) => node.getChildren(sf).find((c) => c.getStart(sf) <= offset && offset < c.getEnd()) ?? null;
    const target = writeTarget(ts);
    return async (lsp, ref) => {
      const file = fromUri(ref.uri);
      const sf = source(file);
      const offset = sf.getPositionOfLineAndCharacter(ref.range.start.line, ref.range.start.character);
      let node = sf;
      for (let next = deepest(sf, node, offset); next; next = deepest(sf, node, offset)) node = next;
      // The reference is a name (a.status, a['status'], or a declaration's name): its expression is the access around it.
      const access = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node ? node.parent : null;
      if (access) return target(access);
      // A property's declaration writes the state when it has an initializer; a plain name is written as a target is.
      if (node.parent && ts.isPropertyDeclaration(node.parent) && node.parent.name === node) return Boolean(node.parent.initializer);
      if (node.parent && ts.isPropertySignature(node.parent) && node.parent.name === node) return false;
      return ts.isIdentifier(node) ? target(node) : true;
    };
  },
};

// The adapter's state and entry points, from its surface.json; fails closed when it is missing or empty.
export function readSurface(adapter) {
  const file = path.join(adapter, 'surface.json');
  if (!fs.existsSync(file)) throw new SurfaceError('the adapter has no surface.json: the surface check cannot run, so it fails');
  let s;
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new SurfaceError('the adapter\'s surface.json is not JSON: the surface check cannot run, so it fails');
  }
  // The guarded state in the one format every rule record uses (stateEntries, kernels.mjs).
  const state = stateEntries(s?.state);
  if (!state || !Array.isArray(s.entryPoints) || !s.entryPoints.length || !s.entryPoints.every((e) => typeof e === 'string')) throw new SurfaceError('surface.json must name its state ([{"file", "symbol"}]) and its entry points');
  if (s.trustedPackages !== undefined && !(Array.isArray(s.trustedPackages) && s.trustedPackages.every((p) => typeof p === 'string'))) throw new SurfaceError('surface.json trustedPackages must list package names');
  try {
    return { ...s, state, entries: entryKinds(s.entryPoints) };
  } catch (error) {
    throw new SurfaceError(`surface.json: ${error.message}`);
  }
}

// The language server of the state's file, as the factory's LSP tooling configures it (scripts/lsp/lib/common.mjs): the
// pack's servers with the repository's `lsp.servers` on top, `pack:` and `${worktree}` expanded, the command resolved
// (the pack's rule tooling, node_modules/.bin, then PATH; a server inside the checkout is refused), its `env`, and its
// `prepare` command (prepareServer runs it first). The LSP tooling is loaded only here, when a surface check runs.
export async function surfaceServer(config, pack, file, { tooling = null, stateDir = null } = {}) {
  const { mergeServers, serverForFile } = await import('../../lsp/lib/common.mjs');
  const lsp = await lspSettings(config);
  const server = serverForFile({ servers: mergeServers(pack?.lsp?.config?.lsp?.servers ?? [], lsp.servers).map((s) => ({ ...s, extensions: (s.extensions ?? []).map((e) => e.toLowerCase()) })) }, file);
  if (!server) throw new SurfaceError(`no language server of the ${pack?.id ?? 'stack'} pack reads ${path.extname(file).toLowerCase()} files: the surface check fails closed`);
  const { command, args, env, resolve } = await serverLaunch(config, pack, server, tooling, stateDir);
  const prepare = server.prepare?.command ? { ...resolve(server.prepare.command, server.prepare.args), label: server.prepare.label ?? 'prepare', timeoutSec: server.prepare.timeoutSec ?? lsp.prepareTimeoutSec } : null;
  return { cmd: command, args, env, prepare, scope: server.scope ?? null, id: server.id, extensions: (server.extensions ?? []).map((e) => e.toLowerCase()), reportsState: Boolean(server.reportsState), loadTimeoutSec: server.loadTimeoutSec ?? lsp.loadTimeoutSec, callTimeoutSec: lsp.callTimeoutSec };
}

// The LSP tooling's settings; under the gate, the base branch's (SOL-12 and N4, council round 2: trustedConfig), never
// the change's own.
async function lspSettings(config) {
  const { loadConfig } = await import('../../lsp/lib/common.mjs');
  try {
    return loadConfig(config.root, trustedLsp(config));
  } catch (error) {
    throw new SurfaceError(`the repository's language server settings cannot be read (${error.message})`);
  }
}

// How `server` starts: its command resolved (a pack with rule tooling runs its server from there, never the checkout's
// node_modules), its env expanded, and `resolve` for its prepare command. A server inside the checkout is refused; under
// the gate, a server whose binary the checkout chooses (the dotnet pack's local tool) is told the version its pack pins
// and runs only that one (council round 2, N4).
async function serverLaunch(config, pack, server, tooling, stateDir) {
  const { expand, resolveCommand } = await import('../../lsp/lib/common.mjs');
  // `${stateDir}`: the server's state folder, the surface check's own (never the checkout's .git/lsp, which it cannot write).
  const vars = { worktree: config.root, factory: config.installRoot, stateDir: stateDir ?? lspStateDir(config.root) };
  const resolve = (command, args) => {
    const cmd = expand(command, vars);
    const own = tooling && !/[/\\]/.test(cmd) ? path.join(tooling, 'node_modules', '.bin', cmd) : null;
    return own && fs.existsSync(own) ? { command: own, args: (args ?? []).map((a) => expand(a, vars)) } : resolveCommand(config.root, cmd, (args ?? []).map((a) => expand(a, vars)));
  };
  const pin = trustedLsp(config) ? pack?.lsp?.pins?.[server.id]?.version : null;
  const env = { ...Object.fromEntries(Object.entries(server.env ?? {}).map(([k, v]) => [k, expand(v, vars)])), ...(pin ? { FACTORY_LSP_PIN: pin } : {}) };
  const { command, args } = resolve(server.command, server.args);
  const inside = insideCheckout(config, [command, ...args]);
  if (inside) throw new SurfaceError(`the ${server.id} language server runs ${inside}, inside the checkout: the surface check runs only a server from outside it (the factory, the pack's tooling, PATH), never one the change could ship; it fails closed`);
  return { command, args, env, resolve };
}

// The first of `parts` (a server's command and arguments) that names a file inside the checkout, or null (council round
// 2, N4: a change could ship the server that judges it). An argument counts when it is a path (it holds a separator).
function insideCheckout(config, parts) {
  const root = fs.realpathSync(config.root);
  return parts.find((p) => {
    if (typeof p !== 'string' || (!path.isAbsolute(p) && !p.includes('/'))) return false;
    const abs = path.resolve(config.root, p);
    return fs.existsSync(abs) && isInside(fs.realpathSync(abs), root);
  }) ?? null;
}

// Runs a server's prepare command (restoring its tools) before it starts, with the LSP tooling's own runner
// (common.mjs runPrepare), with the variables `env` added; a failure fails the check closed.
async function prepareServer(config, server, box, env = {}) {
  if (!server.prepare) return;
  const { runPrepare } = await import('../../lsp/lib/common.mjs');
  // A restore of the change's dependencies is the one step the pack may let reach the network (surface.sandbox.network).
  const step = box(server.prepare.command, server.prepare.args, { step: 'prepare', env });
  // Its output is kept, so a failure says why (the last lines, in the problem).
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'surface-prepare-')), 'prepare.log');
  const fd = fs.openSync(log, 'w');
  let r;
  try {
    r = await runPrepare({ command: step.cmd, args: step.args }, { cwd: config.root, env: step.env, timeoutSec: server.prepare.timeoutSec, out: fd });
  } finally {
    fs.closeSync(fd);
  }
  const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-6).join(' | ');
  removeQuietly(path.dirname(log));
  if (!r.ok) throw new SurfaceError(`the ${server.id} language server's prepare step (${server.prepare.label}) failed (${r.what}${tail ? `: ${tail.slice(-800)}` : ''}); the surface check fails closed`);
}

// The state symbols named `name` in a documentSymbol answer (lsp-symbols.mjs: a server may add the type, as Roslyn's
// `Status : Status`): each { start, range }, its name's position and its whole declaration.
const stateDeclarations = (symbols, name, at) => flatSymbols(symbols, at).filter((s) => s.bare === name && STATE_KINDS.has(s.kind)).map(({ symbol: s }) => ({ start: (s.selectionRange ?? s.location?.range ?? s.range).start, range: s.range ?? s.location?.range }));

// The references of the state that write it (`isWrite`: the pack's classifier), and every file that refers to it.
async function writers(lsp, root, state, isWrite) {
  const found = [];
  const files = new Set();
  for (const { file, symbol } of state) {
    const abs = path.join(root, file);
    const text = fs.readFileSync(abs, 'utf8');
    const lines = text.split('\n');
    // The state's declaration as the server names it (a field, property or variable of that name: a type of the same
    // name is another symbol), else every textual occurrence, in order.
    const declared = stateDeclarations(await lsp.request('textDocument/documentSymbol', { textDocument: { uri: uri(abs) } }), symbol, offsets(text));
    const at = declared.length ? declared.map((d) => d.start) : lines.flatMap((l, line) => [...l.matchAll(new RegExp(`(?<![\\w$#])${escapeRe(symbol)}(?![\\w$])`, 'g'))].map((m) => ({ line, character: m.index })));
    if (!at.length) throw new SurfaceError(`${file} has no ${symbol}`);
    // The first occurrence the server resolves (one in a comment or a string has none). With the declaration included, a
    // symbol has at least one reference: when no occurrence resolves, the check cannot know the writers and fails.
    let refs = [];
    for (const position of at) {
      refs = await lsp.request('textDocument/references', { textDocument: { uri: uri(abs) }, position, context: { includeDeclaration: true } });
      if (Array.isArray(refs) && refs.length) break;
    }
    if (!Array.isArray(refs) || !refs.length) throw new SurfaceError(`the language server resolves no occurrence of ${symbol} in ${file}`);
    for (const ref of refs) {
      files.add(path.relative(root, fromUri(ref.uri)));
      // A write inside the state's own declaration is its initial value, part of constructing the object.
      const initial = ref.uri === uri(abs) && declared.some((d) => d.range && inside(d.range, ref.range.start));
      if (!initial && (await isWrite(lsp, ref))) found.push({ ...ref, symbol });
    }
  }
  return { found, files };
}

// Whether a call-hierarchy item is one of the adapter's entry points: `file#name` names it exactly; a bare name counts only
// in the files of the rule's state (a function of the same name elsewhere is another function, never an entry point). An
// entry's kind and parameters (`static make()`) are the entry readers' to judge (ENTRY_READERS); here it names the function.
const isEntry = (root, item, surface) => {
  const file = path.relative(root, fromUri(item.uri));
  const name = bareName(item.name);
  return surface.entries.some(({ name: e }) => e === `${file}#${name}` || (e === name && surface.state.some((s) => s.file === file)));
};

// Each writer's function, and where it is reached from that the adapter's entry points do not cover: a function nobody in
// the product calls, or a cycle of calls (a recursive function) nothing outside it calls (SOL-05, round 3: a recursive
// writer was dropped as already visited). The walk goes up the callers from the writer, stopping at the entry points,
// and groups the functions into their cycles (strongly connected components). Each group nothing outside it calls and
// holding no entry point is reported (every other group is called from one of those, or only from entry points). A
// recursive helper only an entry point (and itself) calls is covered. `seen` is not shared: each writer is walked whole.
async function roots(lsp, root, ref, seen, surface) {
  const at = offsets(fs.readFileSync(fromUri(ref.uri), 'utf8'));
  const fn = innermost(flatSymbols(await lsp.request('textDocument/documentSymbol', { textDocument: { uri: ref.uri } }), at), at(ref.range.start), FUNCTION_KINDS)?.symbol;
  const where = `${path.relative(root, fromUri(ref.uri))}:${ref.range.start.line + 1}`;
  if (!fn) throw new SurfaceError(`a write of the rule's state at ${where} is in no function the language server can name`);
  const items = await lsp.request('textDocument/prepareCallHierarchy', { textDocument: { uri: ref.uri }, position: fn.selectionRange.start });
  if (!items?.length) throw new SurfaceError(`the language server cannot resolve the calls of ${fn.name} (${where})`);
  const graph = await callerGraph(lsp, root, items[0], surface);
  const groups = cycles(graph);
  const groupOf = new Map(groups.flatMap((g, i) => g.map((k) => [k, i])));
  // A group nothing outside it calls, holding no entry point: the product can call it without the adapter.
  const source = (g, i) => !g.some((k) => graph.get(k).callers.some((c) => groupOf.get(c) !== i)) && !g.some((k) => graph.get(k).entry);
  return groups.filter(source).map((g) => {
    const { item, callers } = graph.get(g[0]);
    return { name: bareName(item.name), where: `${path.relative(root, fromUri(item.uri))}:${item.selectionRange.start.line + 1}`, writer: bareName(fn.name), writerAt: where, cycle: g.length > 1 || callers.includes(g[0]) };
  });
}

// The callers of `start`, up to the entry points: key -> { item, entry, callers: [key] }; every file's callers count,
// tests included (council round 11, SOL-45: a test root a build file ships).
async function callerGraph(lsp, root, start, surface) {
  const key = (item) => `${item.uri}#${item.selectionRange.start.line}`;
  const graph = new Map();
  const queue = [start];
  while (queue.length) {
    const item = queue.shift();
    if (graph.has(key(item))) continue;
    const entry = isEntry(root, item, surface);
    const calls = entry ? [] : (await lsp.request('callHierarchy/incomingCalls', { item })) ?? [];
    graph.set(key(item), { item, entry, callers: [...new Set(calls.map((c) => key(c.from)))] });
    queue.push(...calls.map((c) => c.from));
  }
  return graph;
}

// The strongly connected components of the caller graph (Tarjan's algorithm, iterative): each a list of keys.
function cycles(graph) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  let next = 0;
  for (const start of graph.keys()) {
    if (index.has(start)) continue;
    const work = [[start, 0]];
    while (work.length) {
      const frame = work[work.length - 1];
      const [v, i] = frame;
      if (i === 0) {
        index.set(v, next);
        low.set(v, next++);
        stack.push(v);
        onStack.add(v);
      }
      const callers = graph.get(v).callers;
      if (i < callers.length) {
        frame[1]++;
        const w = callers[i];
        if (!index.has(w)) work.push([w, 0]);
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
        continue;
      }
      work.pop();
      if (work.length) low.set(work[work.length - 1][0], Math.min(low.get(work[work.length - 1][0]), low.get(v)));
      if (low.get(v) === index.get(v)) {
        const group = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          group.push(w);
        } while (w !== v);
        out.push(group);
      }
    }
  }
  return out;
}

// The surface check's server, ready to start: its pack's rule tooling, the server and its sandbox (`own` its folder),
// its prepare step run, and the pack's write classifier. Throws why it cannot start.
async function startSurface(config, p, state, own, ruleFiles) {
  const tooling = packTooling(config, p);
  const server = await surfaceServer(config, p, state[0].file, { tooling, stateDir: path.join(own, 'server', 'state') });
  const scoped = await ruleScope(config, server, own, ruleFiles);
  if (scoped) server.env = { ...server.env, ...scoped.env };
  const box = serverSandbox(config, p, server, { dir: own, tooling });
  await prepareServer(config, server, box, msbuildList(config, p, own));
  const built = await evaluateBuild(config, p, server, box, ruleFiles, scoped?.projects ?? null);
  const classify = CLASSIFIERS[p?.rules?.surface?.writes ?? 'highlight'];
  if (!classify) throw new SurfaceError(`the ${p?.id} pack names no known write classifier (${p.rules.surface.writes}): the surface check fails closed`);
  return { server, tooling, box, built, isWrite: classify({ config, root: config.root, tooling }) };
}

// The rule's projects as the server's solution (council round 15, SOL-64 and C15-RESTORE: the prepare step restored and the
// server loaded eShop's whole solution, whose MAUI apps need workloads a Linux runner cannot install, so every dotnet rule
// failed closed): a server with a scope module (the dotnet pack's scope.mjs) restores and loads the projects that
// compile a file of the rule's (its area and state) or reference one, through any number of references, and the
// projects those reference, written as a solution filter in the check's folder `dir`. A project outside it cannot name
// the rule's types; the build evaluation fails a project it finds compiling or referencing the rule's files that the
// filter left out (projects.mjs). { env, projects } (the filter's projects, absolute real paths), or null: no rule files,
// no scope module, or no project of the solution holding them (the whole solution loads; the evaluation then names
// what compiles the rule's files).
export async function ruleScope(config, server, dir, ruleFiles) {
  if (!ruleFiles || !server.scope?.module) return null;
  const { loadScope } = await import('../../lsp/lib/common.mjs');
  const refuseInside = (file) => {
    if (insideCheckout(config, [file])) throw new SurfaceError(`the ${server.id} language server's scope module ${file} is inside the checkout: the surface check runs only the factory's (failing closed)`);
  };
  const { scope } = await loadScope(server, { root: config.root, vars: { worktree: config.root, factory: config.installRoot }, allowed: refuseInside });
  const r = await scope({ worktree: config.root, owns: ruleFiles, stateDir: path.join(dir, 'scope'), options: { ...server.scope.options, referrers: true } });
  if (!r?.ok || !r.projects?.length) return null;
  return { env: r.env, projects: new Set(r.projects.map((p) => realPath(path.resolve(path.dirname(r.solution), p)))) };
}

// The checkout paths that only projects of the solution outside `loaded` (absolute) compile, in any evaluation: a file no
// project of the solution compiles, or one a project outside the solution compiles, is not one (each fails in the build
// evaluation, projects.mjs, and is asked about like any other).
function outsideFiles(config, evaluation, loaded) {
  const rel = (f) => checkoutPath(config.root, f);
  const inSolution = new Set(evaluation.solutionProjects ?? []);
  const evaluations = (evaluation.evaluations ?? []).filter((e) => inSolution.has(e.project));
  const inLoaded = new Set(evaluations.filter((e) => loaded.has(e.project)).flatMap((e) => e.compile ?? []).map(rel));
  return new Set(evaluations.filter((e) => !loaded.has(e.project)).flatMap((e) => e.compile ?? []).map(rel).filter((f) => !inLoaded.has(f)));
}

// The app's file-based programs (the pack's `surface.programs`, dogfood c48: .NET 10's `dotnet run app.cs`): each file
// the check reads with a line `directive` matches, and the projects its `project` lines name (the first group), resolved
// from the file's folder, a folder to the one project file in it (`surface.evaluate.projects` extensions): absolute real
// paths, null for one that resolves to no single project file. [{ file, projects }]; none for a pack that names none.
export function filePrograms(config, p, server) {
  const spec = p?.rules?.surface?.programs;
  if (!spec) return [];
  const extensions = p.rules.surface.evaluate?.projects ?? [];
  const isProject = (f) => extensions.includes(path.extname(f).toLowerCase());
  const resolve = (target) => {
    try {
      const found = fs.statSync(target).isDirectory() ? fs.readdirSync(target).filter(isProject).map((f) => path.join(target, f)) : [target];
      return found.length === 1 && isProject(found[0]) ? realPath(found[0]) : null;
    } catch {
      return null;
    }
  };
  return checkedFiles(config, server).flatMap((file) => {
    const text = fs.readFileSync(path.join(config.root, file), 'utf8');
    if (!new RegExp(spec.directive, 'm').test(text)) return [];
    return [{ file, projects: [...text.matchAll(new RegExp(spec.project, 'gm'))].map((m) => resolve(path.resolve(config.root, path.dirname(file), m[1].replace(/\\/g, '/')))) }];
  });
}

// The app's files (tracked, and untracked but not ignored: detect.mjs repoFiles; a CI checkout holds no untracked one),
// the rule store's aside (its adapters are the rule's approved check, hash-locked, built by the gate itself).
const appFiles = (config) => {
  const store = storePath(config);
  return repoFiles(config.root).filter((f) => f !== store && !f.startsWith(`${store}/`));
};

// The app's files the surface check reads: its files (appFiles) of the server's languages.
const checkedFiles = (config, server) => appFiles(config).filter((f) => server.extensions.includes(path.extname(f).toLowerCase()));

// The app's MSBuild files (projects.mjs msbuildFiles of appFiles, the list the evaluation reads, so never an ignored
// build output), for the prepare step, which fetches the MSBuild SDKs they name (council round 17, FU-R17-CC-2:
// packs/dotnet/lsp/prepare.mjs): written to the check's folder `own`, which every step reads, one checkout path a line,
// and named by FACTORY_MSBUILD_FILES; none for a pack that evaluates no build.
export function msbuildList(config, p, own) {
  const spec = p?.rules?.surface?.evaluate;
  if (!spec) return {};
  const file = path.join(own, 'msbuild-files.txt');
  writeText(file, msbuildFiles(appFiles(config), spec).join('\n'));
  return { FACTORY_MSBUILD_FILES: file };
}

// What the app's build compiles, against what the check reads (council round 12, SOL-46 and SOL-47; projects.mjs): a
// pack whose build reads project files evaluates them in the sandbox (`surface.evaluate`: its script, run as the step
// `evaluate` after the restore, writes the evaluation as JSON), every project file of the app (appFiles) named, and
// with it every other MSBuild file of the app (`imports`), read as written. `ruleFiles`: the rule's files (its area
// and state), whose projects the build rules judge (projects.mjs), or null; `loaded` the projects the server loads
// (ruleScope), or null for the whole solution. { problems, outside }: the problems (one that cannot run fails closed) and
// the checkout paths only projects the server does not load compile (none without `loaded`, or when the evaluation
// failed).
async function evaluateBuild(config, p, server, box, ruleFiles, loaded) {
  const spec = p?.rules?.surface?.evaluate;
  if (!spec) return { problems: [], outside: new Set() };
  const { runPrepare } = await import('../../lsp/lib/common.mjs');
  const step = box(process.execPath, [path.join(p.dir, spec.script), 'EVALUATION', ...evaluationArgs(appFiles(config), spec)], { step: 'evaluate' });
  const out = path.join(step.dir, 'evaluation.json');
  const log = path.join(step.dir, 'evaluate.log');
  const fd = fs.openSync(log, 'w');
  let r;
  try {
    r = await runPrepare({ command: step.cmd, args: step.args.map((a) => (a === 'EVALUATION' ? out : a)) }, { cwd: config.root, env: step.env, timeoutSec: spec.timeoutSec, out: fd });
  } finally {
    fs.closeSync(fd);
  }
  const failed = (problem) => ({ problems: [problem], outside: new Set() });
  if (!r.ok || !fs.existsSync(out)) return failed(`the ${p.id} pack's build evaluation failed (${r.what ?? 'it wrote no evaluation'}: ${fs.readFileSync(log, 'utf8').trim().split('\n').slice(-3).join(' | ').slice(-600)}); what the app compiles cannot be read, so the surface check fails closed`);
  try {
    const evaluation = JSON.parse(fs.readFileSync(out, 'utf8'));
    const apart = programsApart(config.root, evaluation, filePrograms(config, p, server), ruleFiles);
    const problems = compileSetProblems(config.root, evaluation, checkedFiles(config, server), ruleFiles, loaded, uncheckedLanguages(p, appFiles(config)), apart);
    return { problems, outside: new Set([...(loaded ? outsideFiles(config, evaluation, loaded) : []), ...apart]) };
  } catch (error) {
    return failed(`the ${p.id} pack's build evaluation cannot be read (${error.message}); the surface check fails closed`);
  }
}

// Conditional compilation in the app's files (the pack's `surface.conditional`: council round 12, the lead's ruling: the
// language server reads one configuration's symbols, and the release build compiles code under another's, which no
// check read): `patterns` over each file without its comments (`raw`: as written, for a directive in a comment such as
// Go's `//go:build`), each failing at its line, and `names` over each file's checkout path (Go's `_windows.go`). Its
// `scope`: `state`, the state's files, the files that write the state and the files of the code the entry points run
// (`stateFiles`: council round 13, the owner's simplification for C#, so a `#if DEBUG` elsewhere in the app is no
// problem; round 14, acceptance B: a `#if` in a helper the entry points call), else every file the check reads (round
// 13, R13-4, R13-5: a Rust `cfg` or a Go build tag anywhere in the app chose a writer the server never saw). A pack that
// names none reads no file for it.
function conditionalCode(config, p, server, stateFiles) {
  const spec = p?.rules?.surface?.conditional;
  if (!spec?.patterns?.length && !spec?.names?.length) return [];
  const files = (spec.scope === 'state' ? stateFiles.filter((f) => server.extensions.includes(path.extname(f).toLowerCase())) : checkedFiles(config, server)).filter((f) => !spec.skip || !new RegExp(spec.skip).test(f));
  const named = files.filter((f) => (spec.names ?? []).some((n) => new RegExp(n).test(f))).map((f) => `cannot follow ${spec.what} in ${f}: its file name makes it a file of one build only (failing closed)`);
  return [...denied(config, files, spec.patterns ?? [], spec.what, { pack: spec.raw ? null : p }), ...named];
}

// The app's files the server holds in no project it loaded (council round 12, SOL-46: Roslyn reads such a file as a
// loose one, with no semantic tokens and no references, so a writer there and every read went unseen), by the pack's
// way of asking (`surface.loaded`: `projectContexts`, the server's project contexts of a document, none a miscellaneous
// one). Each file fails, closed; a server that cannot answer fails every file. `outside` (evaluateBuild): the files only
// projects the server does not load compile are not asked about (council round 15, SOL-64: with the rule's projects
// loaded, a file of eShop's MAUI apps, which cannot name the rule's types, is in no project the server loads).
async function unloadedFiles(lsp, config, p, server, outside) {
  if (p?.rules?.surface?.loaded !== 'projectContexts') return [];
  const out = [];
  for (const f of checkedFiles(config, server).filter((x) => !outside.has(x))) {
    let answer;
    try {
      answer = await lsp.request('textDocument/_vs_getProjectContexts', { _vs_textDocument: { uri: uri(path.join(config.root, f)) } });
    } catch (error) {
      answer = { error: error.message };
    }
    const contexts = answer?._vs_projectContexts;
    if (!Array.isArray(contexts) || !contexts.length || contexts.some((c) => c._vs_is_miscellaneous !== false)) out.push(`${f} is in no project the ${server.id} language server loaded (${answer?.error ?? (contexts?.map((c) => c._vs_label).join(', ') || 'no project context')}), so it reads the file as a loose one and its reads and writes cannot be judged: the surface check fails closed`);
  }
  return out;
}

// Waits for the server to load the project (its load-state file `loading`, when it reports one, and its own status), then
// opens every file of its languages.
async function openProject(lsp, config, server, loading) {
  if (loading) await loaded(loading, server.loadTimeoutSec);
  await lsp.status.loaded(server.loadTimeoutSec);
  for (const f of repoFiles(config.root).filter((f) => server.extensions.includes(path.extname(f)))) lsp.notify('textDocument/didOpen', { textDocument: { uri: uri(path.join(config.root, f)), languageId: LANGUAGE_IDS[path.extname(f)] ?? server.id, version: 1, text: fs.readFileSync(path.join(config.root, f), 'utf8') } });
}

// The shared core of every pack's surface check: the language server of the state's file (surfaceServer, its prepare
// step, its load), every reference of each state field classified write or read (the pack's classifier), and each
// write judged by `judge(lsp, ref, seen)`, which returns its problems; then a model rule's entry reader (`entries({ lsp,
// tooling, legend })`, its problems; `legend` the server's semantic tokens legend) and the writes the server cannot
// place, in the area and every file that refers to the state. Fails closed: anything that keeps the check from starting
// or answering is a problem that names why.
async function checkSurface(config, pack, state, { judge, timeoutMs = null, allowed = [], entries = null, ruleFiles = null }) {
  const p = packById(config.installRoot, pack);
  const own = stepRoot('fs-');
  let start;
  try {
    start = await startSurface(config, p, state, own, ruleFiles);
  } catch (error) {
    removeQuietly(own);
    return [error instanceof SurfaceError ? error.message : `the surface check cannot start: ${error.message.split('\n')[0]}; it fails closed`];
  }
  const { server, isWrite, tooling, box, built } = start;
  const loading = server.reportsState ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'surface-state-')), 'load-state.json') : null;
  const started = box(server.cmd, server.args, { step: 'server', env: loading ? { LSPD_STATE_FILE: loading } : {}, writable: loading ? [path.dirname(loading)] : [] });
  // Each request's limit: the LSP settings' `callTimeoutSec` (the base branch's under the gate), unless the caller sets one.
  const lsp = client(started.cmd, started.args, config.root, timeoutMs ?? server.callTimeoutSec * 1000, started.env);
  try {
    // No processId: a server watches its client by signalling it, which the sandbox refuses outside the step (round 6),
    // and the gate ends the server itself (the reaper).
    const init = await lsp.request('initialize', { processId: null, rootUri: uri(config.root), capabilities: { textDocument: { documentSymbol: { hierarchicalDocumentSymbolSupport: true }, callHierarchy: {}, documentHighlight: {}, semanticTokens: { requests: { full: true }, tokenTypes: [], tokenModifiers: [], formats: ['relative'] } }, experimental: { serverStatusNotification: true } }, workspaceFolders: [{ uri: uri(config.root), name: 'root' }] });
    lsp.notify('initialized', {});
    await openProject(lsp, config, server, loading);
    const seen = new Set();
    const problems = [...built.problems, ...(await unloadedFiles(lsp, config, p, server, built.outside))];
    const { found } = await writers(lsp, config.root, state, isWrite);
    for (const ref of found) problems.push(...(await judge(lsp, ref, seen)));
    // The files of the code the entry reader read (council round 14, acceptance B: a #if in a helper they call).
    const reached = new Set();
    if (entries) problems.push(...(await entries({ lsp, tooling, legend: init?.capabilities?.semanticTokensProvider?.legend, reached })));
    problems.push(...conditionalCode(config, p, server, [...new Set([...state.map((s) => s.file), ...found.map((ref) => path.relative(config.root, fromUri(ref.uri))), ...reached])]));
    // A write the server cannot place (a computed key, reflection) names no field, so it is searched for in every file of
    // the server's languages (council round 2, FU2); it fails only when its receiver could be the guarded state (the
    // owner's ruling: receivers.mjs).
    // A native rule's own folders in the store are its approved check, not the app's code: a change to one gates the rule
    // at its hash (select.mjs gateRules), so they are not searched (the adapter imports the verified module by name).
    const factoryCopy = templateCopy(config, p);
    const store = `${storePath(config)}/`;
    const searched = repoFiles(config.root).filter((f) => server.extensions.includes(path.extname(f).toLowerCase()) && !factoryCopy(f) && !(allowed.length && f.startsWith(store)));
    problems.push(...(await deniedWrites(config, { files: searched, pack: p, state, lsp, tooling, allowed, outside: built.outside })));
    return [...new Set(problems)];
  } catch (error) {
    return [`the ${server.id} language server (${server.cmd}) failed: ${error.message}; the surface check fails closed`];
  } finally {
    lsp.stop();
    if (loading) removeQuietly(path.dirname(loading));
    removeQuietly(own);
  }
}

// A temporary folder of the check removed, best effort: a stopped server may still be writing its own files into it.
function removeQuietly(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // left in the temp folder
  }
}

// How the surface check runs the language server and its prepare step: each in the gate's sandbox (council round 3,
// SOL-15 and CC-25: loading the change's project runs the change's code), as its step (`prepare`, `server`) of the check's
// folder `dir` allows (stepSandbox); the checkout stays read-only (the pack builds into the shared folder, sandbox.env).
// Returns box(cmd, args, { step, env, writable }): the step's { cmd, args, env } and its own folder `dir`.
export function serverSandbox(config, pack, server, { dir, tooling }) {
  return (cmd, args, { step, env = {}, writable = [] }) => {
    const plan = stepSandbox(pack, dir, step);
    return { ...gateSandbox(config, cmd, args, { ...plan, writable: [...plan.writable, ...writable], tooling, pack, env: { ...server.env, ...env } }), dir: plan.dir };
  };
}

// Each step of the surface check in a sandbox of its own (ruling on the NuGet restore, council round 3): its own folder
// under the check's `shared` one, network only where the pack names the step (`surface.sandbox.network`: the restore),
// and write access to the shared folders the pack names for that step (`surface.sandbox.writes`: the restore writes the
// package cache and its outputs; the server, offline, only its build outputs) and no other. Every step reads `shared`.
// `restored`: the shared folder the network steps restore the change's packages into, which they write
// (`surface.sandbox.restored`, `{restored}` in the steps' variables). `stepEnv`: the step's own variables
// (`surface.sandbox.env`, filled by the gate's sandbox like the pack's: council round 15, SOL-64b, the evaluation and the
// server read the restored folder as NuGet's fallback, which no other step of the gate has).
export function stepSandbox(pack, shared, step) {
  const own = pack?.rules?.surface?.sandbox ?? {};
  const dir = path.join(shared, step);
  fs.mkdirSync(dir, { recursive: true });
  const network = (own.network ?? []).includes(step);
  const restored = own.restored ? path.join(shared, own.restored) : null;
  const writable = [...(own.writes?.[step] ?? []).map((w) => path.join(shared, w)), ...(network && restored ? [restored] : [])];
  for (const w of writable) fs.mkdirSync(w, { recursive: true });
  return { dir, shared, writable, readable: [shared], network, restored, stepEnv: own.env?.[step] ?? {} };
}

// A server that reports its load state (`reportsState`, such as the dotnet pack's Roslyn proxy): wait until it is
// ready, so its answers cover the whole project; one that exits or does not load in time fails the check.
async function loaded(file, timeoutSec) {
  const { loadProblems, loadState } = await import('../../lsp/lib/common.mjs');
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const state = loadState(file);
    // A project the server could not load leaves it reading single files, which would miss writers in other files.
    if (state === 'ready' && loadProblems(file).length) throw new SurfaceError(`the language server could not load the project (${loadProblems(file)[0]})`);
    if (state === 'ready') return;
    if (state === 'exited') throw new SurfaceError('the language server exited while loading the project');
    if (Date.now() > deadline) throw new SurfaceError(`the language server did not load the project within ${timeoutSec} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

// The checkout at its real path (council round 12, SOL-46: macOS's temp folder is a link, and a language server knows a
// project's files by their real paths, so it read the gate's export as loose files and found no reader and no writer):
// what every surface check compares paths with.
const realRoot = (config) => ({ ...config, root: fs.realpathSync(config.root) });

// The check of a rule proved on a model: [] when every writer of its state (the adapter's surface.json) is reached only
// through the adapter's entry points, else one problem per place.
// `area`: the rule's area (its globs), which the code the entry points run must stay inside (entries.mjs areaRule) and
// whose projects the build rules judge (projects.mjs); without one, every file counts as the rule's.
export async function surfaceProblems(linked, pack, adapter, { timeoutMs, area = null } = {}) {
  const config = realRoot(linked);
  let surface;
  try {
    surface = { ...readSurface(adapter), area: area ? new Set(areaFiles(config, area).files) : null };
  } catch (error) {
    if (error instanceof SurfaceError) return [error.message];
    throw error;
  }
  const reader = ENTRY_READERS[packById(config.installRoot, pack)?.rules?.surface?.entries];
  if (!reader) return [`the ${pack} pack names no reader of a model rule's entry points (its rules.json surface.entries): the surface check fails closed`];
  const foreign = (ref) => {
    if (!reader.ownWrite) return [];
    const text = fs.readFileSync(fromUri(ref.uri), 'utf8');
    const where = `${path.relative(config.root, fromUri(ref.uri))}:${ref.range.start.line + 1}`;
    return reader.ownWrite(text, offsets(text)(ref.range.start)) ? [] : [`a write of ${ref.symbol} on another object than its own (${where}): ${INPUT_RULE}`];
  };
  const judge = async (lsp, ref, seen) => [...foreign(ref), ...(await roots(lsp, config.root, ref, seen, surface)).map((r) => `${r.writer} (${r.writerAt}) writes the rule's state and is reached from ${r.name} (${r.where}), ${r.cycle ? 'which calls itself through a cycle no entry point of the adapter reaches' : 'which the adapter does not call'}`)];
  const entries = (ctx) => reader.problems(config, surface, ctx);
  return checkSurface(config, pack, surface.state, { judge, timeoutMs, entries, ruleFiles: surface.area && [...surface.area, ...surface.state.map((s) => s.file)] });
}

// A model pack's reader of its entry points, the one key that runs the input rule (rules.json `surface.entries`;
// council round 10, SOL-41; round 11, FU-R11-3): what it refuses in the state's files ({ problems(config, surface, {
// lsp, tooling, legend }) }) and whether a write of the state is on its own object ({ ownWrite }, or null). TypeScript's
// reads the state's files with the pack's compiler (reflective.mjs entryRules: the private, closure, synchronous and
// input rules); C#'s with the language server (entries.mjs: the signatures, csharpReads).
const ENTRY_READERS = {
  typescript: { problems: tsEntryProblems, ownWrite: null },
  csharp: { problems: csharpEntryProblems, ownWrite: csharpOwnWrite },
};
function tsEntryProblems(config, surface, { tooling }) {
  return entryRules(config, toolingTs(tooling), surface).map((r) => refProblem(config.root, r, `(${r.name})`));
}
async function csharpEntryProblems(config, surface, { lsp, legend, reached }) {
  const out = [];
  for (const file of new Set(surface.state.map((s) => s.file))) {
    const entries = surface.entries.filter((e) => !e.name.includes('#') || e.name.startsWith(`${file}#`)).map((e) => ({ ...e, name: e.name.split('#').pop() }));
    const symbols = new Set(surface.state.filter((s) => s.file === file).map((s) => s.symbol));
    const found = [...csharpSignatures(fs.readFileSync(path.join(config.root, file), 'utf8'), entries), ...(await csharpReads(lsp, { root: config.root, file, symbols, legend, entries, area: surface.area, reached }))];
    out.push(...found.map((p) => `${p.name} (${p.file ?? file}:${p.line}): ${p.rule ?? INPUT_RULE}`));
  }
  return out;
}

// The check of a rule a native verifier proves (F8): its proof is about the verified file, so every write to the state
// fields the rule guards (`formal.state`) must be in that file; a write anywhere else fails, naming the place.
export async function nativeSurfaceProblems(linked, pack, { state, verified, timeoutMs }) {
  const config = realRoot(linked);
  if (!state?.length) return [`the rule names no state field it guards (its formal folder's ${STATE_FILE}): the surface check cannot run, so it fails`];
  const judge = async (lsp, ref) => {
    const file = path.relative(config.root, fromUri(ref.uri));
    return file === verified ? [] : [`${ref.symbol} is written at ${file}:${ref.range.start.line + 1}, outside the verified ${verified}`];
  };
  return checkSurface(config, pack, state, { judge, timeoutMs, allowed: [verified] });
}

// Each match of the pack's `patterns` in `files` (checkout paths), over each file's whole text without its comments
// (loads.mjs readCode) so a construct split across lines is found, as "cannot follow <what> on line N of <file>: <line>
// (failing closed)".
function denied(config, files, patterns = [], what, { pack, ts }) {
  const out = [];
  for (const rel of files) {
    const f = readCode(config.root, rel, pack, ts);
    for (const pattern of patterns) for (const m of f.code.matchAll(new RegExp(pattern, 'g'))) out.push(`cannot follow ${what} on line ${f.line(m.index)} of ${rel}: ${f.lineText(m.index)} (failing closed)`);
    for (const pattern of patterns) {
      const spelt = respelled(f, pattern);
      if (spelt) out.push(`cannot follow ${what} spelled with an escape or a compatibility character in ${rel}: the compiler reads ${JSON.stringify(spelt)} (failing closed)`);
    }
  }
  return out;
}

// The project's module resolver for a specifier that is not relative (SOL-06, round 2): the TypeScript compiler's (from
// the pack's rule tooling, never the checkout: `ts`, loadsTs), with the checkout's tsconfig.json (its `paths` and
// `baseUrl`, and the workspace packages its lockfile links); else (a pack that reads no TypeScript) Node's from the
// importing file (a package's own name through its `exports`, node_modules). Returns { file } (an absolute path), {
// external: true } for a Node builtin or a registry package the lockfile records that resolves to no file (council round
// 14, SOL-62: the gate's export has no node_modules; npm-lock.mjs), or { error }.
function moduleResolver(config, ts) {
  const locked = lockedPackages(config.root).packages;
  return (from, spec) => {
    if (isBuiltin(spec)) return { external: true };
    try {
      const viaTs = ts ? ts.resolveModuleName(spec, from, tsCompilerOptions(ts, config.root), ts.sys).resolvedModule?.resolvedFileName : null;
      return { file: viaTs ?? createRequire(from).resolve(spec) };
    } catch (error) {
      return locked.has(packageOf(spec)) ? { external: true } : { error: error.message.split('\n')[0] };
    }
  };
}

// The files the area's files load, through any number of imports (`packs/<id>/rules.json` `imports.static`, a pattern
// whose groups capture the specifier), inside the checkout: a relative one by its path, any other by the project's
// module resolver (moduleResolver). An import that resolves to no file, or a relative one to a file outside the
// checkout, is a problem: the check cannot read what it loads. A package (a file under node_modules, or outside the
// checkout) is a dependency, not the project's code, and is not followed.
function importClosure(config, start, { pattern, parser, ts, extensions }) {
  const files = new Set(start);
  const problems = [];
  const queue = [...start];
  const resolve = moduleResolver(config, ts);
  const local = (abs) => {
    const rel = path.relative(config.root, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules') ? rel : null;
  };
  while ((pattern || parser) && queue.length) {
    const rel = queue.shift();
    const from = path.join(config.root, rel);
    const text = fs.readFileSync(from, 'utf8');
    // The loads by the pack's parser (SOL-06, round 3: a comment no longer hides one), else by its pattern.
    const loads = parser === 'typescript' ? tsLoads(ts, rel, text) : { specs: [...text.matchAll(new RegExp(pattern, 'g'))].map((m) => m.slice(1).find(Boolean)).filter(Boolean), problems: [] };
    problems.push(...loads.problems);
    for (const spec of loads.specs) {
      let target;
      if (spec.startsWith('.')) {
        const abs = path.resolve(path.dirname(from), spec);
        // By its path, else by the resolver (TypeScript's `./x.js` for `x.ts`).
        const found = [abs, ...extensions.map((e) => `${abs}${e}`), ...extensions.map((e) => path.join(abs, `index${e}`))].find((f) => fs.existsSync(f) && fs.statSync(f).isFile()) ?? resolve(from, spec).file;
        target = found && local(found);
        if (!target) {
          problems.push(`cannot resolve the import ${spec} of ${rel} to a file of the checkout (failing closed)`);
          continue;
        }
      } else {
        const r = resolve(from, spec);
        if (r.external) continue;
        if (r.error) {
          problems.push(`cannot resolve the import ${spec} of ${rel} (${r.error}; failing closed)`);
          continue;
        }
        target = local(fs.realpathSync(r.file));
        if (!target) continue;
      }
      if (files.has(target)) continue;
      files.add(target);
      queue.push(target);
    }
  }
  return { files: [...files], problems };
}

// Whether a checkout file is a byte-for-byte copy of the pack's own adapter template in a rule's adapter (the factory's
// code, as the import check treats it, not the app's: the typescript template loads fast-check with createRequire). A
// copy that differs in any byte is the change's, and searched like any file.
function templateCopy(config, pack) {
  const template = path.join(pack?.dir ?? '', 'rules', ADAPTER);
  const store = storePath(config);
  return (rel) => {
    const parts = rel.split('/');
    const inAdapter = rel.startsWith(`${store}/`) && parts[store.split('/').length + 1] === ADAPTER;
    const own = inAdapter && path.join(template, ...parts.slice(store.split('/').length + 2));
    return Boolean(own) && fs.existsSync(own) && fs.statSync(own).isFile() && fs.readFileSync(own).equals(fs.readFileSync(path.join(config.root, rel)));
  };
}

// Fail-closed import parsing: the rule's own adapter files (not the pack's template), the files of the rule's area (its
// globs expanded as the store reads them) and every file they load, against the pack's patterns of a load it cannot
// follow (`packs/<id>/rules.json` `imports.deny`: a dynamic import of a computed name, reflection, eval). An area entry
// naming no file, an import that resolves to nothing, and each denied load fail the check, naming the place.
export function importProblems(config, pack, { adapter, area }) {
  const p = packById(config.installRoot, pack);
  const template = path.join(p?.dir ?? '', 'rules', ADAPTER);
  const own = (rel) => !fs.existsSync(path.join(template, rel));
  const extensions = p?.extensions ?? [];
  const adapterFiles = fs.existsSync(adapter) ? fs.readdirSync(adapter, { recursive: true }).filter((f) => fs.statSync(path.join(adapter, f)).isFile() && own(f) && extensions.includes(path.extname(f))).map((f) => path.relative(config.root, path.join(adapter, f))) : [];
  const { files, missing } = areaFiles(config, area);
  let tooling;
  try {
    tooling = packTooling(config, p);
  } catch (error) {
    return [`${error.message}: the import check cannot resolve the project's modules (failing closed)`];
  }
  let ts;
  try {
    ts = p?.rules?.imports?.parser === 'typescript' || p?.rules?.comments === 'typescript' ? toolingTs(tooling) : null;
  } catch (error) {
    return [error.message];
  }
  const closure = importClosure(config, [...adapterFiles, ...files], { pattern: p?.rules?.imports?.static, parser: p?.rules?.imports?.parser, ts, extensions });
  return [...missing.map((glob) => `the area ${glob} names no file of the checkout: the import check cannot read it (failing closed)`), ...closure.problems, ...denied(config, closure.files, p?.rules?.imports?.deny, 'the load', { pack: p, ts }), ...reaching(config, closure.files, { pack: p, ts })];
}

// What reaches code the check cannot read in the import closure (reflective.mjs: eval and Function by any route, a
// computed member of a module, ...), resolved by the language, never matched by spelling (council round 4, CC-30).
function reaching(config, files, { pack, ts }) {
  const refs = reflectiveRefs(config, { files, pack, ts }).filter((r) => r.blanket);
  return refs.map((r) => refProblem(config.root, r, r.name));
}
