// The languages' own parsers, as the rule gate reads code with them (council round 3, the owner's ruling after F11 and
// R3-1 to R3-4: checks that match spellings keep losing, so the cheat and refusal checks read the language's parse).
// Each parser is a small helper next to this file, run with a trusted toolchain, that parses only (it never imports,
// builds or runs the code it reads), and prints what it read as JSON:
//   Python  parsers/py_facts.py with the Nagini toolchain's Python (else the runner's `python3`): `ast`, whose names
//           are NFKC as Python reads them
//   Go      parsers/gofacts (go/parser and go/types), built once with the runner's Go into the parsers' folder
//   Java    parsers/JavaFacts.java with the runner's JDK (javac's own tree; OpenJML's patched JDK cannot run it)
//   TS, JS  the TypeScript compiler from the pack's rule tooling (receivers.mjs)
// A file a parser cannot read, or a parser that is missing, fails closed. The annotation languages the parsers do not
// see (JML and Gobra's ghost code live in comments) keep the kernels' word lists, read after the lexical gate
// (lexical.mjs), where no spelling can mean another word. Each parser's own tool is trusted by its content as
// `factory rules install-toolchains` recorded it (the owner's ruling before round 5, CC-33): see `trustedTool`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSettings, setting } from '../../pipeline/lib/settings.mjs';
import { onPath, sha } from '../../pipeline/lib/util.mjs';
import { runToolSync } from './check.mjs';
import { RECORD, contentProblem, recordContent } from './content.mjs';
import { KERNELS, OPENJML_IN_FILE_LABEL, OPENJML_OPTIONS, PARSED, PYTHON_DYNAMIC, unmeasuredLines } from './kernels.mjs';
import { ToolchainError, toolchainHome } from './toolchain.mjs';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'parsers');

export class ParseError extends Error {}

// How long a parse may take unless the caller passes its settings' `rules.parseTimeoutSec` (`opts.timeoutSec`).
const PARSE_TIMEOUT = defaultSettings().rules.parseTimeoutSec;
// The parse options a gate's settings give: its time limit, and the parsers' folder, resolved like every toolchain
// folder (toolchainHome: existing, outside the checkout). A folder that fails that is the parse's problem (`problem`),
// failing closed on first use.
export function parseOptions(config) {
  try {
    return { timeoutSec: setting(config, 'rules.parseTimeoutSec'), records: toolchainHome(config, 'parsers', PARSERS_HOME) };
  } catch (error) {
    if (!(error instanceof ToolchainError)) throw error;
    return { timeoutSec: setting(config, 'rules.parseTimeoutSec'), problem: error.message };
  }
}

// ---- the parsers' own tools ------------------------------------------------------------------------------------------
// The Go toolchain, the JDK and the Python the helpers run with, each verified by its content before its first run in a
// process (content.mjs): a folder that holds its own record (a kernel's toolchain, such as Nagini's) by that one; the
// system's Go, JDK or Python by the record install-toolchains keeps for it in the parsers' folder (`opts.records`, the
// setting `rules.toolchains.parsers`, parseOptions; by default ~/.factory-parsers), where the Go helper is built and
// recorded the same way.
export const PARSERS_HOME = '~/.factory-parsers';
// The parsers' tools, by the name a pack's resolver gives them (`surface.reflective.resolver`).
export const PARSER_TOOLS = ['python', 'go', 'java'];
// The parsers' folder of `opts`, or a ParseError: the gate parses only with tools it can verify.
const parsersFolder = (opts) => {
  if (opts.problem || !opts.records) throw new ParseError(`${opts.problem ?? 'no parsers folder (rules.toolchains.parsers)'}: the gate parses only with tools it verified, so it fails closed`);
  return opts.records;
};

// A tool's folder and the program to run there (never a stand-in on PATH): Go's root (from its real `go`), the JDK
// (JAVA_HOME, else macOS's java_home, else the real `java`'s), and the real interpreter `python` names. Null when missing.
export function parserTool(name, { python = 'python3' } = {}) {
  const real = (cmd) => {
    const found = path.isAbsolute(cmd) ? cmd : onPath(cmd);
    return found && fs.existsSync(found) ? fs.realpathSync(found) : null;
  };
  const inRoot = (bin) => bin && { root: path.dirname(path.dirname(bin)), cmd: bin };
  if (name === 'python') return inRoot(real(python));
  if (name === 'go') return inRoot(real('go'));
  const macHome = process.platform === 'darwin' ? runToolSync('/usr/libexec/java_home', [], { timeoutSec: PARSE_TIMEOUT }).stdout?.trim() : null;
  const home = process.env.JAVA_HOME || macHome || (real('java') && path.dirname(path.dirname(real('java'))));
  return home && fs.existsSync(home) ? { root: fs.realpathSync(home), cmd: path.join(fs.realpathSync(home), 'bin', 'java') } : null;
}

// Where install-toolchains keeps the record of the tool `name` whose folder is `root`.
const recordOf = (opts, name, root) => path.join(parsersFolder(opts), `${name}-${sha(root, 16)}.json`);

// Records the parsers' tools `names` as they are here (install-toolchains), each that is missing skipped. Returns the
// folders recorded.
export function recordParserTools(names, opts = {}) {
  const tools = names.map((name) => [name, parserTool(name, opts)]).filter(([, tool]) => tool && !fs.existsSync(path.join(tool.root, RECORD)));
  for (const [name, tool] of tools) recordContent(tool.root, { at: recordOf(opts, name, tool.root) });
  return tools.map(([, tool]) => tool.root);
}

const verified = new Map();
// `dir` verified against its content record (`at`, else its own) once per process; a ParseError naming `what` (the gate
// fails closed) when it is not the one recorded. The one check of every parser tool and of the Go helper.
function verifiedFolder(what, dir, at) {
  const key = `${at ?? ''}\0${dir}`;
  if (!verified.has(key)) verified.set(key, contentProblem(dir, at ? { at } : {}));
  if (verified.get(key)) throw new ParseError(`${what} is not the one recorded (${verified.get(key)}); the gate fails closed`);
}

// The parser tool `name` ({ root, cmd }), its folder verified against its record; a ParseError when it is missing or not
// the one recorded. A kernel whose toolchain runs that tool (Nagini's venv runs its base Python) reads its root by it.
export function trustedTool(name, opts = {}) {
  const tool = parserTool(name, opts);
  if (!tool) throw new ParseError(`no ${name} to parse with: the gate reads this code with its parser only, so it fails closed`);
  verifiedFolder(`the ${name} the gate parses with`, tool.root, fs.existsSync(path.join(tool.root, RECORD)) ? null : recordOf(opts, name, tool.root));
  return tool;
}

// A helper's JSON output, or a ParseError naming the parser and why it did not run.
function runParser(what, cmd, args, { input, timeoutSec = PARSE_TIMEOUT } = {}) {
  const r = runToolSync(cmd, args, { input, maxBuffer: 256 * 1024 * 1024, timeoutSec });
  if (r.error || r.status !== 0) throw new ParseError(`${what} did not run (${r.error?.message ?? `exit ${r.status}: ${`${r.stderr ?? ''}`.trim().split('\n').slice(-3).join(' ')}`}); the gate reads this code with its parser only, so it fails closed`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new ParseError(`${what} printed no facts; the gate fails closed`);
  }
}

// py_facts.py on a request, with the interpreter `opts.python`.
const pyFacts = (request, opts) => runParser(`Python's parser (${opts.python ?? 'python3'})`, trustedTool('python', opts).cmd, ['-I', path.join(HERE, 'py_facts.py')], { input: JSON.stringify(request), timeoutSec: opts.timeoutSec });
// Python's parse of `files` (absolute paths), with what the surface check's `rules` refuse.
export const pythonFacts = (files, { rules = {}, ...opts } = {}) => pyFacts({ files, rules }, opts);
// What the verified Python module `file` defines, its functions that write a `guarded` name, and its parameters without
// a plain-name annotation and an entry check of their exact type after only the `contracts` calls (module mode).
export const pythonModule = (file, { guarded, contracts, values = [], statement = null }, opts = {}) => pyFacts({ module: file, guarded, contracts, values, statement }, opts);

// The Go helper, built once per its source by the trusted Go into a folder of its own in the parsers' folder (no
// sandboxed step can write there), recorded there by its content like the tools, and verified the same way each time it
// is reused.
function goHelper(opts = {}) {
  const dir = path.join(HERE, 'gofacts');
  const sources = fs.readdirSync(dir).filter((f) => f.endsWith('.go')).sort().map((f) => path.join(dir, f));
  const home = path.join(parsersFolder(opts), `gofacts-${sha(sources.map((s) => fs.readFileSync(s, 'utf8')).join('\0'), 16)}`);
  const bin = path.join(home, 'gofacts');
  if (fs.existsSync(home)) {
    verifiedFolder(`the Go helper ${bin}`, home);
    return bin;
  }
  const tmp = `${home}.${process.pid}`;
  fs.mkdirSync(tmp, { recursive: true });
  const r = runToolSync(trustedTool('go', opts).cmd, ['build', '-o', path.join(tmp, 'gofacts'), ...sources], { cwd: dir, env: { ...process.env, GOWORK: 'off', GOFLAGS: '', GO111MODULE: 'on', CGO_ENABLED: '0' }, timeoutSec: opts.timeoutSec ?? PARSE_TIMEOUT });
  if (r.error || r.status !== 0) throw new ParseError(`the Go parser could not be built (${r.error?.message ?? `${r.stderr}`.trim().split('\n')[0]}): the gate reads Go with go/parser and go/types only, so it fails closed`);
  recordContent(tmp);
  fs.renameSync(tmp, home);
  return bin;
}

// go/types over the verified file `target` with the other files of its package.
export const goVerifiedFacts = (target, others, opts = {}) => runParser('Go\'s type checker', goHelper(opts), ['verified', target, ...others], opts);
// go/types over the packages of `files` that can reach the verified file's (surface.go): what outside it could write
// one of the guarded `fields`.
export const goSurface = (target, fields, files, opts = {}) => runParser('Go\'s type checker', goHelper(opts), ['surface', target, fields.join(','), ...files], opts);
// go/parser over each of `files`: the uses of the `packages` (reflect, unsafe), and //go:linkname.
export const goRefs = (files, packages = [], opts = {}) => (files.length ? runParser('Go\'s parser', goHelper(opts), ['refs', packages.join(','), ...files], opts) : []);
// javac's parse of `files`, with the uses of the `names` (reflective types and methods) and of any JDK package `jdk` does
// not list (the pack's surface.reflective).
export const javaFacts = (files, { names = [], jdk = [] } = {}, opts = {}) => (files.length ? runParser('javac\'s parser (java)', trustedTool('java', opts).cmd, [path.join(HERE, 'JavaFacts.java'), names.join(','), jdk.join(','), ...files], opts) : []);

// ---- the kernels' cheats, read from the parse ------------------------------------------------------------------------
// Each refusal's words are the kernel's (kernels.mjs PARSED, OPENJML_OPTIONS): one list per kernel. The kernel's cheat
// words are the word scan's alone (kernels.mjs wordsUsed, on the code as the compiler reads it).

const PY_ENDING = new Set(['BaseException', 'Exception', 'RuntimeError', 'RecursionError', 'MemoryError']);
const JAVA_ENDING = new Set(['Throwable', 'Error', 'StackOverflowError', 'VirtualMachineError', 'OutOfMemoryError']);
const jmlOption = (name) => OPENJML_OPTIONS.some((o) => o.toLowerCase() === name.split('.').pop().toLowerCase());

// Functions or methods (in their order in the file, each { name, refs }) that name themselves or one defined after
// them: recursion, direct or mutual, that a verifier without a termination check accepts.
const recursive = (defs) => defs.filter((d, i) => defs.slice(i).some((later) => d.refs.includes(later.name))).map((d) => d.name);
const said = (label, details) => details.map((d) => `${label} (${d})`);

// A file's cheats from its parse: [label (detail)]. `role` is the file's (`code`, `spec`, `proofs`); the shipped code's
// own refusals (`in the shipped code`) apply to it only.
const CHEATS = {
  nagini: (f, role) => {
    const L = PARSED.nagini;
    return [
      ...said(L.encoding, f.encoding !== 'utf-8' ? [f.encoding] : []),
      ...said(L.while, f.whiles.map((n) => `line ${n}`)),
      ...said(L.recursion, recursive(f.defs)),
      ...said(L.ending, f.handlers.filter((h) => !h.types.length || h.types.some((x) => x === '?' || PY_ENDING.has(x))).map((h) => `line ${h.line}`)),
      ...said(L.arithmetic, role === 'code' ? f.arithmetic.map((a) => `${a.op} at line ${a.line}`) : []),
      ...said(L.dunder, f.findings.filter((x) => x.rule === 'dunder').map((x) => `${x.name}, line ${x.line}`)),
      ...said(L.import, f.findings.filter((x) => x.rule === 'import').map((x) => `${x.name}, line ${x.line}`)),
    ];
  },
  openjml: (f, role) => {
    const L = PARSED.openjml;
    const code = role === 'code';
    return [
      ...said(OPENJML_IN_FILE_LABEL, f.annotations.filter((a) => jmlOption(a.name)).map((a) => `@${a.name}`)),
      ...said(L.ending, f.catches.filter((c) => c.types.some((x) => JAVA_ENDING.has(x.split('.').pop()))).map((c) => `line ${c.line}`)),
      ...said(L.recursion, code ? recursive(f.methods.map((m) => ({ name: m.name, refs: m.calls }))) : []),
      ...said(L.native, code ? f.methods.filter((m) => m.modifiers.includes('native')).map((m) => `${m.name}, line ${m.line}`) : []),
      ...said(L.bodyless, code ? f.methods.filter((m) => !m.body && !m.modifiers.includes('native')).map((m) => `${m.name}, line ${m.line}`) : []),
      ...said(L.open, code ? f.classes.filter((c) => c.kind === 'CLASS' && !c.modifiers.includes('final')).map((c) => `${c.name}, line ${c.line}`) : []),
    ];
  },
};

// The cheats the parse of a native rule's files finds (the gate's `shipped` step): [label]. `files`: [{ name, abs,
// role }], the shipped code first; `check`: the rule's locked check files (Go type-checks the package with them);
// `python`: the Python to parse with. A Python file of the rule imports only what the pack allows (its standard-library
// modules, each with its attribute allow-list), the rule's own files (the verified `code`, the statement `spec`, which sit beside it in the crate: never a
// module of the same name) and the contract library.
export function parsedCheats(tool, files, { check = [], ...opts } = {}) {
  if (tool === 'nagini') {
    const k = KERNELS.nagini;
    const own = [...files.map((f) => f.name), ...check, k.native.code, k.spec, k.proofs, ...k.native.adapter].map((f) => path.basename(f, '.py'));
    const { dunders, imports } = PYTHON_DYNAMIC();
    const rules = { dunders, imports: { attributes: imports.attributes, contracts: imports.contracts, ruleFiles: own } };
    return pythonFacts(files.map((f) => f.abs), { ...opts, rules }).flatMap((facts, i) => fileCheats(tool, facts, files[i]));
  }
  if (tool === 'openjml') {
    const java = javaFacts(files.map((f) => f.abs), {}, opts);
    const loops = java.flatMap((facts, i) => (facts.error || files[i].role !== 'code' ? [] : said(PARSED.openjml.loop, unmeasuredLines(fs.readFileSync(files[i].abs, 'utf8'), facts.loops, /\b(loop_)?decreas(es|ing)\b/).map((n) => `line ${n}`)).map((l) => `${files[i].name}: ${l}`)));
    return [...java.flatMap((facts, i) => fileCheats(tool, facts, files[i])), ...loops];
  }
  if (tool === 'gobra') return goCheats(files, check, opts);
  return [];
}

// Go's: the verified file type-checked with its package (the statement, proofs and check).
function goCheats(files, check, opts) {
  const code = files.find((f) => f.role === 'code');
  const facts = goVerifiedFacts(code.abs, [...files.filter((f) => f !== code).map((f) => f.abs), ...check], opts);
  if (facts.error) return [`${code.name} does not type-check (${facts.error}); the gate reads Go with go/types only`];
  const L = PARSED.gobra;
  const text = fs.readFileSync(code.abs, 'utf8');
  return [
    ...said(L.defined, [...new Map((facts.defined ?? []).map((d) => [d.name, d])).values()].map((d) => `${d.name}, line ${d.line}`)),
    ...said(L.unmeasured, unmeasuredLines(text, [...(facts.funcs ?? []), ...(facts.loops ?? [])], /\bdecreases\b/).sort((a, b) => a - b).map((n) => `line ${n}`)),
    ...said(L.bodyless, (facts.bodyless ?? []).map((n) => `line ${n}`)),
    ...said(L.foreign, (facts.foreign ?? []).map((d) => `${d.name}, line ${d.line}`)),
  ].map((l) => `${code.name}: ${l}`);
}

// One file's cheats from its facts, each naming the file.
function fileCheats(tool, facts, file) {
  if (facts.error) return [`${file.name} does not parse (${facts.error}); the gate fails closed`];
  return [...new Set(CHEATS[tool](facts, file.role))].map((c) => `${file.name}: ${c}`);
}

// The Python to parse with: the Nagini toolchain's (`home`), else the runner's.
export const pythonOf = (home) => (home && fs.existsSync(path.join(home, 'bin', 'python')) ? path.join(home, 'bin', 'python') : 'python3');
