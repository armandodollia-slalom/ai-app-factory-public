// The writes the language server cannot place, found by what a reference resolves to, never by how it is spelled (council
// round 3, R3-4): an alias (`s = setattr`, `const { assign } = Object`, `import r "reflect"`), an escaped name or a
// computed key reaches the same API. Each pack's language reads the files the surface check reads:
//   typescript  the TypeScript compiler's checker, by name (the owner's ruling, round 5: the language enforces no type, so
//               nothing is judged by its receiver; tsRefs)
//   python      Python's ast, by name (the same ruling; py_facts.py, pythonRefs)
//   go          go/parser: a use of a listed package (reflect, unsafe) however it is imported, and //go:linkname; go/types
//               for what could write the guarded state outside the verified file (goWrites)
//   java        javac's tree: a use of a JDK package off the pack's list (`jdk`: java.lang.reflect, java.lang.invoke,
//               Unsafe; the JDK rule) or of a listed type or method (`names`: the class loaders, Class#forName; the
//               reflection rule), as javac attributes it, and a method reference to a set* method; each fails
// A reference with `why` fails whatever its receiver; one without is judged by its receiver's type.
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { goRefs, goSurface, javaFacts, parseOptions, pythonFacts, pythonModule } from './parsed.mjs';
import { tsCompilerOptions } from './ts-options.mjs';
import { writeTarget } from './ts-writes.mjs';
import { literalSpecifier, loadOf, readSource } from './loads.mjs';
import { repoFiles } from '../../factory/lib/detect.mjs';
import { KERNELS, runtimeCopyOf, stemOf } from './kernels.mjs';
import { ENTRY_KIND, INPUT_RULE, areaRule } from './entries.mjs';
import { packageOf } from './npm-lock.mjs';
import { checkoutPath, realPath } from '../../pipeline/lib/util.mjs';

// The reflective references of `files` (checkout paths): [{ rel, line, col, name, receiver, why }], `line` 1-based,
// `col` 0-based in characters, `receiver` the { line, col, name } of what the call writes through, or null; `why`, when
// set, why it fails without a receiver to judge. `state`: the guarded fields ([{ file, symbol }]); `allowed`: the files
// whose writes of them are the rule's own (a native rule's verified file).
export function reflectiveRefs(config, { files, pack, ts = null, python = 'python3', state = [], allowed = [] }) {
  const spec = pack?.rules?.surface?.reflective;
  if (!spec || !files.length) return [];
  const abs = (rel) => path.join(config.root, rel);
  const opts = parseOptions(config);
  const symbols = [...new Set(state.map((s) => s.symbol))];
  const unreadable = (rel, error) => ({ rel, line: 1, col: 0, name: `a file its parser cannot read (${error})`, receiver: null });
  const byFile = (list, toCol, why = null) => list.flatMap((facts, i) => (facts.error ? [unreadable(files[i], facts.error)] : facts.reflective.map((r) => ({ rel: files[i], line: r.line, col: toCol(r.col), name: r.name, receiver: r.receiver ? { ...r.receiver, col: toCol(r.receiver.col) } : null, ...(why ? { why: why(r.name, r.rule) } : {}) }))));
  if (spec.resolver === 'python') return pythonRefs(config, { files, spec, kernel: pack.rules.kernel, symbols, verified: allowed[0], opts: { python, ...opts }, unreadable });
  if (spec.resolver === 'go') return byteColumns(config, [...byFile(goRefs(files.map(abs), spec.names, opts), (c) => c - 1), ...goWrites(config, { files, symbols, verified: allowed[0], opts })]);
  if (spec.resolver === 'java') return [...byFile(javaFacts(files.map(abs), spec, opts), (c) => c - 1, (n, rule) => (rule === 'jdk' ? WHY.jdk(n) : WHY.reflection(n)))];
  if (spec.resolver === 'typescript') return tsRefs(config, ts, files, spec, state);
  return [];
}

// A reference's problem (`ref`: { rel, line, why }), the one wording of a place the check cannot follow (council round
// 12, FU-R12-3): `cannot follow <what> on line N of <file>: <that line> (<why>; failing closed)`.
export function refProblem(root, ref, what, why = ref.why) {
  const line = (readSource(path.join(root, ref.rel)).split('\n')[ref.line - 1] ?? '').trim().slice(0, 100);
  return `cannot follow ${what} on line ${ref.line} of ${ref.rel}: ${line} (${why}; failing closed)`;
}

// Why each refusal fails, by the rule it breaks (the owner's ruling, round 5: TypeScript, JavaScript and Python enforce no
// type, so the surface check judges by name), for the problem's text; one table for every language judged so.
const WHY = {
  reserved: (n, file) => `the reserved-name rule: ${n} is a guarded name or one ${file} defines or imports, and outside that file nothing may store, delete or look it up by name, or declare a member of a guarded field's name, whatever its receiver`,
  dynamic: (n) => `the dynamic-store rule: ${n} can store a property under any name, so it fails in every source file of the app`,
  dunder: (n) => `the dunder rule: ${n} reaches what an object or its code is made of, so it fails in every source file of the app`,
  'writer-value': (n, file) => `the verified-name rule: ${n} writes the guarded state, and outside ${file} it may only be called directly, never taken as a value`,
  call: (n, file) => `the verified-name rule: ${n} writes the guarded state, and this call does not resolve to its declaration in ${file}`,
  blanket: (n) => `the code-runner rule: ${n} reaches code the check cannot read, so it fails in every source file of the app`,
  module: (n) => `the code-runner rule: the module ${n} runs code the check cannot read, so a load of it fails in every source file of the app`,
  import: (n) => `the import rule: ${n} is outside what a Python file may use beside the verified code (the standard-library modules and attributes packs/python/rules.json allows, the app's own modules, its declared dependencies)`,
  interpreter: (n) => `the interpreter rule: ${n} reaches a frame or a traceback, and through it every module's globals, so it fails in every source file of the app`,
  subclass: (n, file) => `the subclass rule: ${n}: no class may be based on a class ${file} defines or imports, or on a built-in scalar, enum or numeric type, no such type is aliased, and no class is made by a call (type, a metaclass, an enum type)`,
  guard: (n, file) => `the type-guard rule: ${n} in ${file}: each parameter of a verified function has a plain-name annotation (a builtin, or a class ${file} defines; no string, Annotated, dotted or aliased form, no *args or **kwargs) and the function checks its exact type first (a method's own self or cls against its class), after only its docstring and contract calls whose arguments are names, literals, comparisons, not, and, or, Result(), Old(x), type(x) and the statement's functions (if type(x) is not int: raise Exception(...)), so no value of another class reaches the verified code`,
  builtin: (n, file) => `the builtin rule: ${n} in ${file}: the verified module reads each builtin by its own name only: nothing in it binds a builtin's name (a parameter, a variable, a function, a class or an import named int, type or bool) or takes a PEP 695 type parameter (def step[T]), and staticmethod and classmethod are bare decorators only, so every guard reads the builtin itself`,
  lying: (n) => `the lying-value rule: ${n}: outside the verified file a class defines no dunder method or attribute but those packs/python/rules.json lists (no comparison, hash, conversion, copy or attribute hook), so no value lies to the verified code about what it is`,
  final: (n, file) => `the final rule: ${n} holds the guarded state, so ${file} marks it @final (typing.final)`,
  private: (n, file) => `the private rule: ${n} in ${file} must be ES #private, so the runtime refuses every access from outside the class (a Proxy, a subclass, a descriptor or a computed name included)`,
  interposer: (n) => `the interposition rule: ${n} can stand between the verified code and the objects it reads, so any reference to it fails in every source file of the app`,
  reflection: (n) => `the reflection rule: ${n} reaches fields and methods by name at run time, so any use of it fails in every Java file of the app`,
  jdk: (n) => `the JDK rule: ${n}: Java code of the app uses only the JDK packages packs/java/rules.json lists (surface.reflective.jdk: no java.beans, XML decoding, java.lang.reflect, java.lang.invoke or class loading), so a use of any other fails in every Java file of the app`,
  loader: (n) => `the loader rule: ${n} is CommonJS's module loader, which loads any module by a name the check cannot read once it is passed on, so outside a direct require('...') call (and module.exports) it fails in every source file of the app`,
  computed: (n) => `the computed-member rule: ${n} reads a member by a key that is neither a literal nor a number, which can name any member (constructor, and Function through it), so outside the state's own files it fails (a Map replaces an object read by string keys)`,
  sync: (n, file) => `the synchronous rule: ${n} in ${file} runs part of the guarded class's code later, after its caller has read the state (the model is synchronous), so the guarded class has no async function, generator, await or yield`,
  inputs: (n, file) => `${INPUT_RULE} (${n} in ${file})`,
  closure: (n, file) => `the closure rule: ${n} in ${file} carries the class's #private access out of the class (a function made inside it, a static block, or a private method taken as a value), so the guarded class has none`,
  global: (n) => `the global rule: ${n} is a binding of the global scope (the library's, one no file declares, or one an ambient declaration names), so a write of it or of a member of it changes what every file reads under that name; it fails in every source file of the app`,
  initName: (n, file) => `the import-name rule: ${n} is bound by a package of ${file}'s import path, so an import of that path could give another module than the verified one; the package's __init__.py binds no name of the path (not even by re-exporting it) and defines no __getattr__`,
  load: (n) => `the load rule: ${n}: outside the area a load must name a relative file, a built-in module or a dependency package.json declares, as a literal (a URL, data: or blob: specifier runs code no check reads)`,
};

// The Python refusals (the owner's rulings, rounds 5 and 6: Python enforces no type, so everything is judged by name), in
// every Python file but the verified one, from its parse (py_facts.py), with the pack's lists (`surface.reflective`): a
// store, delete or getattr of a reserved name (the guarded fields and every name the verified module and its statement
// copy define or import), a class member named like a guarded field, a dynamic attribute access, a dunder attribute or
// string, a blanket name, an import or module attribute the pack does not allow, a frame attribute, a subclass of the
// verified classes or a scalar type, a verified writer taken as a value. The verified module's classes that hold the
// guarded state must be marked final. A file the parser cannot read fails closed.
function pythonRefs(config, { files, spec, kernel, symbols, verified, opts, unreadable }) {
  const abs = (rel) => path.join(config.root, rel);
  const none = { defined: [], writers: [], classes: [], notFinal: [], unguarded: [], builtins: [] };
  const names = { guarded: symbols, contracts: spec.contractCalls, values: spec.contractValues, statement: stemOf(KERNELS[kernel].spec) };
  const mod = verified ? pythonModule(abs(verified), names, opts) : none;
  if (mod.error) return [unreadable(verified, mod.error)];
  const copy = verified && runtimeCopyOf(verified, kernel);
  const statement = copy && fs.existsSync(abs(copy)) ? pythonModule(abs(copy), names, opts) : none;
  if (statement.error) return [unreadable(copy, statement.error)];
  const outside = files.filter((f) => f !== verified && f !== copy);
  const python = repoFiles(config.root).filter((f) => f.endsWith('.py'));
  const own = [...new Set(python.flatMap((f) => [...f.split('/').slice(0, -1), path.posix.basename(f, '.py')]))];
  const rules = { ...spec, reserved: [...symbols, ...mod.defined, ...statement.defined], guarded: symbols, writers: mod.writers, classes: [...mod.classes, ...statement.classes], imports: { ...spec.imports, own, root: config.root } };
  const inVerified = (name, why) => ({ rel: verified, line: 1, col: 0, name, receiver: null, why: why(name, verified) });
  const final = [...mod.notFinal.map((c) => inVerified(`the class ${c}`, WHY.final)), ...mod.unguarded.map((p) => inVerified(`the parameter ${p}`, WHY.guard)), ...mod.builtins.map((b) => inVerified(b, WHY.builtin))];
  return [...final, ...(verified ? initBindings(config, verified, names, opts, unreadable) : []), ...pythonFacts(outside.map(abs), { rules, ...opts }).flatMap((facts, i) => (facts.error ? [unreadable(outside[i], facts.error)] : facts.findings.map((f) => ({ rel: outside[i], line: f.line, col: f.col, name: f.rule === 'reserved' ? `a use of ${f.name}` : f.name, receiver: null, why: WHY[f.rule](f.name, verified) }))))];
}

// The names of the verified module's import path that an ancestor package's own `__init__.py` binds (council round 13,
// R13-9: a compatibility alias left by a refactor, `from src.order import orders as code` in src/order/__init__.py, made
// `from src.order import code` give the unverified copy): src/__init__.py may not bind `order`, src/order/__init__.py
// may not bind `code`, by any binding (an import, an assignment, a def or class), nor define a module `__getattr__`,
// which answers any name. The verified import name then resolves to one file. [ref].
function initBindings(config, verified, names, opts, unreadable) {
  const parts = verified.replace(/\.py$/, '').split('/');
  return parts.slice(0, -1).flatMap((_, i) => {
    const init = `${parts.slice(0, i + 1).join('/')}/__init__.py`;
    if (!fs.existsSync(path.join(config.root, init))) return [];
    const facts = pythonModule(path.join(config.root, init), names, opts);
    if (facts.error) return [unreadable(init, facts.error)];
    return [parts[i + 1], '__getattr__'].filter((n) => facts.defined.includes(n)).map((n) => ({ rel: init, line: 1, col: 0, name: `the name ${n}`, receiver: null, why: WHY.initName(n, verified) }));
  });
}

// What outside the verified Go file could write a guarded field (go/types, parsed.mjs goSurface), each failing; a
// package of those that can reach it that does not type-check fails closed.
function goWrites(config, { files, symbols, verified, opts }) {
  if (!verified || !symbols.length) return [];
  const rel = (f) => path.relative(config.root, f);
  return goSurface(path.join(config.root, verified), symbols, files.map((f) => path.join(config.root, f)), opts).map((w) => (w.error ? { rel: rel(w.file), line: 1, col: 0, name: `a package go/types cannot check (${w.error})`, receiver: null } : { rel: rel(w.file), line: w.line, col: w.col - 1, name: w.name, receiver: null, why: `it could write the guarded state outside the verified ${verified}` }));
}

// Go reports columns in bytes: each, and its receiver's, in characters.
function byteColumns(config, refs) {
  const cache = new Map();
  const chars = (rel, line, col) => {
    if (!cache.has(rel)) cache.set(rel, fs.readFileSync(path.join(config.root, rel), 'utf8').split('\n'));
    return Buffer.from(cache.get(rel)[line - 1] ?? '').subarray(0, col).toString().length;
  };
  return refs.map((r) => ({ ...r, col: chars(r.rel, r.line, r.col), receiver: r.receiver ? { ...r.receiver, col: chars(r.rel, r.receiver.line, r.receiver.col) } : null }));
}

// The TypeScript and JavaScript refusals (the owner's ruling, round 5: the language enforces no type, so nothing is
// judged by its receiver), each a reference { rel, line, col, name, why }. In every source file: a library API the pack
// names (`surface.reflective.names`: Object.assign, Reflect.*) by whatever name it resolves through, a computed access to
// the global object, Object or Reflect or either passed on as a value; a runner (`blanket`: eval, Function, createRequire)
// by whatever name, a reaching member (`members`: constructor, prototype, ...), a computed member of a module namespace, an
// import of a code-running module (`modules`: node:vm, ...); a `with` statement; a computed property store. Outside the
// state's own files, its reserved names and writers (reservedUses).
function tsRefs(config, ts, files, spec, state) {
  const abs = (rel) => path.join(config.root, rel);
  const program = tsProgram(ts, config.root, [...files, ...state.map((s) => s.file)]);
  const checker = program.getTypeChecker();
  const target = writeTarget(ts);
  const reserved = reservedUses(ts, program, checker, target, state.map((s) => ({ ...s, file: abs(s.file) })));
  const resolves = libraryApi(ts, program, checker, spec.names ?? []);
  // A runner by its library name (eval, Function), or a library function by its owner and name (`Object.getPrototypeOf`:
  // council round 9, R9-CC-1, a member taken by a string argument), resolved like the pack's `names`.
  const runners = new Set((spec.blanket ?? []).filter((n) => !n.includes('.')));
  const blanketApi = libraryApi(ts, program, checker, (spec.blanket ?? []).filter((n) => n.includes('.')));
  const members = new Set(spec.members ?? []);
  const modules = new Set(spec.modules ?? []);
  // The global object and the library objects a computed member reaches into, and those passed on blind (rules.json).
  const globals = new Set(spec.globals ?? []);
  const values = new Set(spec.values ?? []);
  const app = appCode(config.root, program);
  const outsideRepo = (d) => !app(d, { declarations: true });
  // A runner reached by `node` (a name, or a call through what is no name: `(0, eval)(...)`), by its declaration or its
  // call or construct signature's being the library's, or null.
  // What a runner site is declared by: a name's binding (bindingOf), or a call's resolved signature.
  const declarations = (node) => (ts.isIdentifier(node) ? bindingOf(ts, checker, node)?.declarations ?? [] : [checker.getResolvedSignature(node)?.getDeclaration()].filter(Boolean));
  const runner = (node) => {
    if (!runnerSite(ts, node)) return null;
    const decls = declarations(node);
    const named = decls.map((d) => outsideRepo(d) && libraryName(ts, d)).find((n) => n && runners.has(n));
    if (named) return named === 'FunctionConstructor' ? 'Function' : named;
    return ts.isIdentifier(node) && runners.has(node.text) && !decls.some((d) => !outsideRepo(d)) ? node.text : null;
  };
  const namespaceImport = (e) => ts.isIdentifier(e) && (checker.getSymbolAtLocation(e)?.declarations ?? []).some((d) => ts.isNamespaceImport(d));
  // The global object, Object or Reflect (the library's): a computed key on it reaches any of their members.
  const globalObject = (e) => ts.isIdentifier(e) && globals.has(e.text) && (checker.getSymbolAtLocation(e)?.declarations ?? []).every((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));
  const computed = (node) => ts.isElementAccessExpression(node) && computedKey(ts, node, target) !== null;
  // A dynamic store `node` is (the dynamic-store rule): [name, why] or null.
  const dynamicStore = (node) => {
    if (isReference(ts, node) && resolves(node)) return [node.getText(), WHY.dynamic(node.getText())];
    if (computed(node) && globalObject(node.expression)) return [`a computed access to ${node.expression.getText()}`, WHY.dynamic(`a computed access to ${node.expression.getText()}`)];
    if (ts.isIdentifier(node) && values.has(node.text) && globalObject(node) && passedOn(ts, node)) return [`${node.text} itself passed on as a value`, WHY.dynamic(node.text)];
    if (computed(node) && target(node)) return [`${node.getText().slice(0, 60)} (a computed property store)`, WHY.dynamic('a computed property store')];
    return ts.isWithStatement(node) ? ['with', WHY.dynamic('a with statement')] : null;
  };
  // Code the check cannot read that `node` reaches (the code-runner rule, which the import check refuses too): [name,
  // why, true] or null.
  const runtime = (node) => declarations(node).every(outsideRepo);
  const member = (node) => memberOf(ts, node, target)?.name;
  const loads = loadRule(ts, config, spec, member, runtime);
  const loaderValue = commonJsLoader(ts, spec.loaders, runtime);
  const codeRunner = (node) => {
    const name = member(node);
    if (members.has(name)) return [`.${name}`, WHY.blanket(`.${name}`), true];
    const api = isReference(ts, node) ? blanketApi(node) : null;
    if (api) return [api, WHY.blanket(api), true];
    const bad = loads(node);
    if (bad) return [bad, WHY.load(bad)];
    if (computed(node) && namespaceImport(node.expression)) return [`a computed member of the module ${node.expression.getText()}`, WHY.blanket('a computed member of a module'), true];
    const mod = loaded(ts, node);
    if (mod && modules.has(mod)) return [`node:${mod}`, WHY.module(`node:${mod}`), true];
    if (loaderValue(node)) return [`${node.text} used as a value`, WHY.loader(node.text), true];
    const run = runner(node);
    return run ? [run, WHY.blanket(run), true] : null;
  };
  // Proxy and Reflect (the pack's `interposers`, the library's): any reference.
  const interposers = new Set(spec.interposers ?? []);
  const interposer = (node) => (ts.isIdentifier(node) && interposers.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && declarations(node).every(outsideRepo) ? [node.text, WHY.interposer(node.text)] : null);
  // A write of a global binding or of a member of one (council round 12, SOL-49: `Error = ...` in any file replaced the
  // library error the input rule lets an entry point construct), rebound or written through, in any file: a name no
  // statement of the app's code declares (an assignment declares nothing, though the checker counts one in JavaScript),
  // the library's, or one an ambient declaration names (`declare var`, an app's .d.ts). CommonJS's `module.exports` and
  // `exports` are the module's own.
  const written = writeTarget(ts, { unplaced: false });
  const declares = (d) => declaring(ts, d) && !program.isSourceFileDefaultLibrary(d.getSourceFile()) && !d.getSourceFile().isDeclarationFile && !(d.flags & ts.NodeFlags.Ambient);
  const moduleExports = (node) => node.text === 'exports' || (node.text === 'module' && ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text === 'exports');
  const globalWrite = (node) => {
    if (!ts.isIdentifier(node) || !isReference(ts, node) || moduleExports(node) || !written(node)) return null;
    return (bindingOf(ts, checker, node)?.declarations ?? []).some(declares) ? null : [`a write of the global ${node.text}`, WHY.global(node.text)];
  };
  // What refuses `node` everywhere: [name, why, blanket] or null.
  const everywhere = (node) => dynamicStore(node) ?? codeRunner(node) ?? interposer(node) ?? globalWrite(node);
  const computedRead = computedReadRule(ts, checker, target);
  const out = [];
  for (const rel of files) {
    const sf = program.getSourceFile(abs(rel));
    if (!sf) continue;
    const own = reserved.own(sf.fileName);
    const visit = (node) => {
      const hit = everywhere(node) ?? (own ? null : reserved.use(node) ?? computedRead(node));
      if (hit) {
        const at = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        out.push({ rel, line: at.line + 1, col: at.character, name: hit[0], receiver: null, why: hit[1], ...(hit[2] ? { blanket: true } : {}) });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  // One problem per place and name (a runner reached by its name and by its call on the same line).
  return [...new Map(out.map((r) => [`${r.rel}:${r.line}:${r.name}`, r])).values()];
}

// The TypeScript program of the checkout's files `rootNames` (checkout paths), JavaScript included, with the checkout's
// compiler options: the one program the TypeScript readers build (tsRefs, entryRules).
const tsProgram = (ts, root, rootNames) => ts.createProgram({ rootNames: [...new Set(rootNames)].map((rel) => path.join(root, rel)), options: { ...tsCompilerOptions(ts, root), allowJs: true, noEmit: true, skipLibCheck: true } });

// The library API the pack names (`names`: Object.assign, Reflect.*) a reference resolves to, by its symbol (through
// an alias) or its call signature: (node) => the name it matched (`Object.assign`), or null.
function libraryApi(ts, program, checker, names) {
  const owner = { Object: 'ObjectConstructor', Reflect: 'Reflect' };
  const wanted = names.map((n) => [n, ...n.split('.')]).map(([name, o, member]) => ({ name, owner: owner[o] ?? o, member }));
  const listed = (decl) => {
    if (!decl || !program.isSourceFileDefaultLibrary(decl.getSourceFile())) return null;
    const member = decl.name?.getText?.() ?? '';
    for (let p = decl.parent; p; p = p.parent) {
      const name = (ts.isInterfaceDeclaration(p) || ts.isModuleDeclaration(p)) && p.name.getText();
      const hit = name && wanted.find((w) => w.owner === name && (w.member === '*' || w.member === member));
      if (hit) return hit.member === '*' ? `${hit.name.slice(0, -1)}${member}` : hit.name;
    }
    return null;
  };
  return (node) => {
    let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const signatures = checker.getTypeAtLocation(node).getCallSignatures();
    return [...(symbol?.declarations ?? []), ...signatures.map((s) => s.getDeclaration())].map(listed).find(Boolean) ?? null;
  };
}

// A member read by a key that is neither a literal nor a number by its form (council round 8, R8-CC-1: `fn[k]` reaches
// `constructor`, and Function through it; round 9, R9-CC-2: a key the checker types as a number was a string at run
// time, so no type is trusted), refused outside the state's own files: (node) => [name, why] or null.
function computedReadRule(ts, checker, target) {
  const numeric = numericForm(ts, checker, target);
  return (node) => {
    const key = computedKey(ts, node, target);
    const said = node.getText().slice(0, 60);
    return key && !numeric(key) ? [`${said} (a computed member read)`, WHY.computed(said)] : null;
  };
}

// Whether a key is a number by its form, whatever flows in at run time: a numeric literal, the counter of a `for` loop
// (declared with let or const in its initialiser from a number so formed, and changed only by ++, -- or += / -= a
// number so formed), and arithmetic (+ - * / % ** | & ^ << >> >>>) or a unary +, - or ~ over those. (e) => boolean.
function numericForm(ts, checker, target) {
  const K = ts.SyntaxKind;
  const arithmetic = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken, K.AsteriskAsteriskToken, K.BarToken, K.AmpersandToken, K.CaretToken, K.LessThanLessThanToken, K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken]);
  const unary = new Set([K.PlusToken, K.MinusToken, K.TildeToken]);
  const steps = new Set([K.PlusEqualsToken, K.MinusEqualsToken]);
  // A counter's every write in its loop: an update, or += / -= a number so formed (`seen`: the counters being judged).
  const binding = (n) => bindingOf(ts, checker, n)?.valueDeclaration;
  const counter = (id, seen) => {
    const decl = binding(id);
    const list = decl && ts.isVariableDeclaration(decl) ? decl.parent : null;
    const loop = list?.parent;
    if (!loop || !ts.isForStatement(loop) || loop.initializer !== list || !(list.flags & ts.NodeFlags.BlockScoped) || seen.has(decl) || !decl.initializer) return false;
    const inner = new Set([...seen, decl]);
    if (!form(decl.initializer, inner)) return false;
    const step = (n) => ts.isPrefixUnaryExpression(n.parent) || ts.isPostfixUnaryExpression(n.parent) || (ts.isBinaryExpression(n.parent) && n.parent.left === n && steps.has(n.parent.operatorToken.kind) && form(n.parent.right, inner));
    return !some(ts, loop, (n) => ts.isIdentifier(n) && n !== decl.name && binding(n) === decl && target(n) && !step(n));
  };
  const form = (e, seen) => {
    if (ts.isParenthesizedExpression(e)) return form(e.expression, seen);
    if (ts.isNumericLiteral(e)) return true;
    if (ts.isPrefixUnaryExpression(e)) return unary.has(e.operator) && form(e.operand, seen);
    if (ts.isBinaryExpression(e)) return arithmetic.has(e.operatorToken.kind) && form(e.left, seen) && form(e.right, seen);
    return ts.isIdentifier(e) && counter(e, seen);
  };
  return (e) => form(e, new Set());
}

// The binding a name is, the one reader of it (council round 10, R10-CC-2: the counter rule's own lookup missed a
// shorthand assignment, `({ i } = { i: 'constructor' })`): a shorthand property (`{ require }`, `{ i } = o`) names the
// value it copies or the variable it stores, not the property it declares; an alias is resolved. The symbol, or undefined.
function bindingOf(ts, checker, node) {
  const symbol = nameBinding(ts, checker, node);
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}
// The binding a name is before an alias is resolved (an import's own binding): the value a shorthand property's name
// copies or stores, else the name's symbol.
const nameBinding = (ts, checker, node) => (shorthandName(ts, node) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node));
// Whether a name is a shorthand property's (`{ force }`, `({ f = force } = o)`'s `f`): it reads or stores a binding.
const shorthandName = (ts, node) => ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node;

// The state's reserved names outside its own files (the owner's ruling, round 5): the guarded fields and every name the
// state's files define (their classes, the classes' members, their functions and variables) may not be stored, whatever
// the receiver; a writer (a method that stores a guarded field on `this`, or calls one that does) may only be called
// directly, and its call must resolve to its declaration in the state's files. { own(file), use(node) => [name, why] }.
function reservedUses(ts, program, checker, target, state) {
  const files = new Set(state.map((s) => s.file));
  const fields = new Set(state.map((s) => s.symbol));
  const names = new Set(fields);
  const methods = [];
  for (const file of files) {
    const sf = program.getSourceFile(file);
    const visit = (n) => {
      for (const name of definedBy(ts, n, sf, target)) names.add(name);
      if ((ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n)) && n.body) methods.push(n);
      ts.forEachChild(n, visit);
    };
    if (sf) visit(sf);
  }
  // A method writes when it stores a guarded field on `this` or calls a method that does: to a fixed point.
  const writers = new Set();
  const thisAccess = (n, test) => ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword && test(n);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of methods.filter((x) => x.name && !writers.has(x.name.getText()))) {
      if (some(ts, m.body, (n) => thisAccess(n, (a) => (fields.has(a.name.text) && target(a)) || (writers.has(a.name.text) && ts.isCallExpression(a.parent) && a.parent.expression === a)))) {
        writers.add(m.name.getText());
        grew = true;
      }
    }
  }
  const where = [...files].map((f) => path.basename(f)).join(', ');
  const direct = (node) => ts.isCallExpression(node.parent) && node.parent.expression === node;
  const declaredHere = (call) => files.has(checker.getResolvedSignature(call)?.getDeclaration()?.getSourceFile().fileName);
  return {
    own: (file) => files.has(file),
    use: (node) => {
      if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ExtendsKeyword) return based(ts, node, names, where);
      const { name: member, taken } = memberOf(ts, node, target) ?? {};
      if (!member) return null;
      // A destructuring takes the member: a writer so taken is a value.
      if (taken) return writers.has(member) ? [member, WHY['writer-value'](member, where)] : null;
      if (names.has(member) && target(node)) return [`a store of ${member}`, WHY.reserved(member, where)];
      if (!writers.has(member)) return null;
      if (!direct(node)) return [member, WHY['writer-value'](member, where)];
      return declaredHere(node.parent) ? null : [`a call of ${member}`, WHY.call(member, where)];
    },
  };
}

// A reference to judge: a member access or a name, but the member name of an access (the access is judged).
const isReference = (ts, node) => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node));
// The name a library declaration is known by: its own, or its interface's (FunctionConstructor's call and construct).
const libraryName = (ts, d) => {
  for (let p = d; p; p = p.parent) if ((ts.isInterfaceDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p)) && p.name) return p.name.getText();
  return null;
};
// Where a runner can be reached: a name (not the member name of an access), or a call through what is no name.
const runnerSite = (ts, node) => (ts.isIdentifier(node) ? !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) : (ts.isCallExpression(node) || ts.isNewExpression(node)) && !ts.isIdentifier(node.expression));
// The module a load names (loads.mjs loadOf: an import, an export from, `import x = require`, require or import() of a
// literal), without its `node:` prefix.
const loaded = (ts, node) => {
  const { specifier } = loadOf(ts, node);
  return literalSpecifier(ts, specifier) ? specifier.text.replace(/^node:/, '').split('/')[0] : null;
};
// Whether `node` is used as a value, not as the object of a member access or as a callee.
const passedOn = (ts, node) => !((ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent)) && node.parent.expression === node) && !(ts.isCallExpression(node.parent) && node.parent.expression === node) && !ts.isBinaryExpression(node.parent);
const literalKey = (ts, e) => ts.isStringLiteralLike(e) || ts.isNumericLiteral(e);

// A class `extends` clause naming a class the state's files define (by name: the language checks no type at run time)
// or no name at all (a computed base can be any class): [name, why], or null.
function based(ts, clause, names, where) {
  const base = clause.types[0]?.expression;
  const name = base && (ts.isIdentifier(base) ? base.text : ts.isPropertyAccessExpression(base) ? base.name.text : null);
  if (name === null) return [`extends ${base?.getText().slice(0, 40)}`, WHY.subclass(`a base that is no name (${base?.getText().slice(0, 40)})`, where)];
  return names.has(name) ? [`extends ${name}`, WHY.subclass(name, where)] : null;
}

// The state's own refusals (the owner's rulings, round 6, SOL-23 and SOL-24, round 7, SOL-27, and round 9, SOL-36):
// each guarded field, and every member of a class that holds one, static or instance (a method, an accessor, a property,
// or a `this.` property so stored), must be ES #private, whatever its body does, but the rule's entry points, each by its
// name and kind (entries.mjs: a getter is its own kind, and no setter is an entry point): only the entry points can then
// be reached from outside the class, by any name, a computed one included. Nothing in that class carries its #private
// access out (round 8, SOL-32: closures) or runs later (round 9, SOL-37: async code, generators), each entry point takes
// exactly its parameters (round 10, SOL-41, the input rule: inputs), and its code reads only what the adapter passes
// (round 11: reads). A model rule's TypeScript entry reader (surface.mjs ENTRY_READERS, rules.json `surface.entries`),
// with the pack's compiler `ts` over the state's files: [{ rel, line, col, name, why }].
export function entryRules(config, ts, { state, entries, trustedPackages = [], area = null }) {
  const abs = (rel) => path.join(config.root, rel);
  const program = tsProgram(ts, config.root, state.map((s) => s.file));
  const checker = program.getTypeChecker();
  const problem = (rel, name, line = 1) => ({ rel, line, col: 0, name, why: WHY.private(name, path.basename(rel)) });
  const fields = state.filter((s) => !String(s.symbol).startsWith('#')).map((s) => problem(s.file, `the guarded field ${s.symbol}`));
  const members = [];
  for (const rel of new Set(state.map((s) => s.file))) {
    const sf = program.getSourceFile(abs(rel));
    // A state file the compiler did not load is no file without problems (council round 12, C12-1's group).
    if (!sf) {
      members.push({ ...problem(rel, 'a state file the TypeScript compiler did not load'), why: WHY.inputs('a file whose code cannot be read', path.basename(rel)) });
      continue;
    }
    const symbols = new Set(state.filter((s) => s.file === rel).map((s) => s.symbol));
    const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    // A node of the code read, in whichever file of the app it is (council round 13, SOL-57: what the class calls in
    // another file is read too), the state file's own included.
    const flagAt = (rule) => ([x, name]) => {
      const file = x.getSourceFile();
      const at = realCheckoutPath(config.root, file.fileName);
      members.push({ ...problem(at, name, file.getLineAndCharacterOfPosition(x.getStart(file)).line + 1), why: WHY[rule](name, path.basename(at)) });
    };
    const visit = (n) => {
      if (ts.isClassLike(n) && holds(ts, n, symbols)) {
        // An entry point names a member of its kind; the class's name and `constructor` name its constructor only.
        const ctor = new Set(['constructor', n.name?.text].filter(Boolean));
        const open = (name, member) => !ts.isPrivateIdentifier(name) && !entries.some((e) => e.name === name.getText(sf) && e.kind === kindOf(ts, member) && !ctor.has(e.name));
        for (const m of n.members) if (named(ts, sf, m) && open(named(ts, sf, m), m)) members.push(problem(rel, `the member ${named(ts, sf, m).getText(sf)}`, line(m)));
        const stored = (x) => {
          if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(x.left) && x.left.expression.kind === ts.SyntaxKind.ThisKeyword && open(x.left.name, ts.findAncestor(x, (a) => a.parent === n))) members.push(problem(rel, `the member ${x.left.name.getText(sf)} (stored on this)`, line(x)));
          ts.forEachChild(x, stored);
        };
        stored(n);
        escapes(ts, n).forEach(flagAt('closure'));
        deferred(ts, n).forEach(flagAt('sync'));
        inputs(ts, sf, n, entries.filter((e) => !ctor.has(e.name) || e.kind !== ENTRY_KIND.INSTANCE), entries.filter((e) => ctor.has(e.name) && e.kind === ENTRY_KIND.INSTANCE)).forEach(flagAt('inputs'));
        const reached = new Map();
        reads(ts, { root: config.root, program, checker, app: appCode(config.root, program), trusted: new Set(trustedPackages), reached }, n).forEach(flagAt('inputs'));
        for (const [file, { node, chain }] of reached) if (area && !area.has(file)) members.push({ ...problem(file, `code the guarded class calls (${chain.join(' -> ')})`, node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1), why: areaRule(file) });
        const own = n.name ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name : null);
        const rebound = own && ts.isIdentifier(own) ? reboundBy(ts, checker, sf, nameBinding(ts, checker, own)) : null;
        if (rebound) flagAt('inputs')([n, `${own.text} (${rebound}: the guarded class is one class)`]);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...fields, ...members];
}
// A member's name: its own, or for a `static constructor()` (which parses as a constructor, but is a static method of
// that name) its keyword; null for the constructor.
const named = (ts, sf, m) => m.name ?? (ts.isConstructorDeclaration(m) && isStatic(ts, m) ? m.getChildren(sf).find((c) => c.kind === ts.SyntaxKind.ConstructorKeyword) : null);
const isStatic = (ts, m) => Boolean(m && ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword));
// A class member's kind, as an entry point names it (entries.mjs ENTRY_KIND; a setter's is its own, which no entry names).
const kindOf = (ts, m) => {
  if (isStatic(ts, m)) return ENTRY_KIND.STATIC;
  if (ts.isGetAccessorDeclaration(m)) return ENTRY_KIND.GETTER;
  return ts.isSetAccessorDeclaration(m) ? ENTRY_KIND.SETTER : ENTRY_KIND.INSTANCE;
};
// What lets a guarded class's entry point take an input the locked adapter never passes (council round 10, SOL-41: each
// was proved while it paid a cancelled order): an entry point's parameters other than its entry's exactly (a default,
// optional, rest or destructured one included), the constructor's other than its entry's (`constructor()`, `Order()`),
// and a #private name on any object but `this` (`other.#status`, `#status in other`; reads judges every other read,
// `arguments` included). [[node, name]].
function inputs(ts, sf, cls, entries, ctorEntries) {
  const out = [];
  const plain = (fn) => (fn?.parameters ?? []).map((p) => (ts.isIdentifier(p.name) && p.name.text !== 'this' && !p.initializer && !p.questionToken && !p.dotDotDotToken ? p.name.text : null));
  const same = (fn, list) => list.some((e) => { const ps = plain(fn); return ps.length === e.params.length && ps.every((p, i) => p === e.params[i]); });
  const fnOf = (m) => (ts.isPropertyDeclaration(m) && m.initializer && ts.isFunctionLike(m.initializer) ? m.initializer : ts.isFunctionLike(m) ? m : null);
  const said = (fn, name) => `the entry point ${name}(${(fn.parameters ?? []).map((p) => p.getText(sf)).join(', ')})`;
  for (const m of cls.members) {
    if (ts.isConstructorDeclaration(m) && !isStatic(ts, m)) {
      if (!same(m, ctorEntries.length ? ctorEntries : [{ params: [] }])) out.push([m, said(m, 'constructor')]);
      continue;
    }
    const name = named(ts, sf, m);
    const covering = name && !ts.isPrivateIdentifier(name) ? entries.filter((e) => e.name === name.getText(sf) && e.kind === kindOf(ts, m)) : [];
    if (covering.length && fnOf(m) && !same(fnOf(m), covering)) out.push([m, `${said(fnOf(m), name.getText(sf))}, declared ${covering.map((e) => `${e.name}(${e.params.join(', ')})`).join(' or ')}`]);
  }
  const visit = (x) => {
    if (ts.isPrivateIdentifier(x) && !(ts.isClassElement(x.parent) && x.parent.name === x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x && x.parent.expression.kind === ts.SyntaxKind.ThisKeyword)) out.push([x, `${x.text} on another object than this (${x.parent.getText(sf).slice(0, 40)})`]);
    ts.forEachChild(x, visit);
  };
  visit(cls);
  return out;
}
// What the guarded class's code reads (council round 11, the lead's ruling on R11-1, SOL-44 and C11-2: a list of the
// mutable state to refuse always left a spelling out, `this.force`, `hook.force`, `Order.force`, an imported object, so
// what may be read is listed instead). In the guarded class, and in each function and class it calls or constructs
// (judged the same way, in turn, in whichever file of the app it is: council round 13, SOL-57, a feature flag another
// file held turned the rule off), a name is read only as
//   a parameter or a local of the code being read (a function inside it included)
//   a #private member of `this`, or a method (called) or getter of the class through `this` (this.#status, this.pay()),
//   in an instance member (round 13, C13-1: in a static member `this` is the class, state every caller shares)
//   a module constant of the code's file holding a primitive literal, or undefined, NaN, Infinity
//   a function of the code's file called, a class of it constructed or its static method called, an app function
//   imported and called (each declared once, and neither assigned nor written a member of by its file: round 12, R12-1
//   and C12-3, round 13, R13-2, a function or class the file rebinds or patches runs another body than the one read), a
//   package's function imported and called (third-party, trusted like the toolchain), or a library error constructed
//   (new Error(...))
// and no member of any value but `this` is read (round 12, SOL-48: an error the class threw and kept came back with a
// member another file set; a plain value has none to read), however it is read: an access, a destructuring, `in`, a
// for-of or for-in, a spread (round 13, R13-1a). Anything else fails: `this.x` of no such member, a member of a value
// (`e.force`, `this.#last.force`, `xs.length`), a member of a function or class (Order.force, hook.force), any other
// module binding, an imported binding read, a global, `this` passed on or in a function that is no method, super,
// new.target and import.meta, a decorator, a base class. A destructuring shorthand's name and default are reads (round
// 12, R12-CC-1), and an instantiation expression's (`pick<T>`) is read. A problem in called code names the calls that
// reach it. `c`: { root, program, checker, app(declaration), trusted (the packages surface.json trusts), reached (each
// file of called code but the class's own, by its real checkout path: { node, chain }, filled here) }. [[node, name]].
function reads(ts, c, cls) {
  const out = [];
  const roots = [cls];
  const via = new Map([[cls, [cls.name?.text ?? 'the guarded class']]]);
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    const chain = via.get(root);
    const join = (node, name) => {
      if (via.has(node)) return;
      via.set(node, [...chain, name]);
      roots.push(node);
      const file = realCheckoutPath(c.root, node.getSourceFile().fileName);
      if (node.getSourceFile() !== cls.getSourceFile() && !c.reached.has(file)) c.reached.set(file, { node, chain: [...chain, name] });
    };
    const said = (n, why) => out.push([n, `${n.getText().replace(/\s+/g, ' ').slice(0, 40)} (${why}${chain.length > 1 ? `, in code the guarded class calls: ${chain.join(' -> ')}` : ''})`]);
    const visit = (n) => {
      const why = readOf(ts, c, n, root, join);
      if (why === SKIP) return;
      if (why) said(n.kind === ts.SyntaxKind.ThisKeyword && ts.isPropertyAccessExpression(n.parent) ? n.parent : n, why);
      ts.forEachChild(n, visit);
    };
    visit(root);
  }
  return out;
}
const SKIP = Symbol('skip');
// Why the node `n` of the code `root` reads what an entry point may not (reads), null when it may, SKIP for a subtree
// that reads nothing (a type; an `implements` clause) or is judged whole. `join(node, name)` adds called code to read.
function readOf(ts, c, n, root, join) {
  if (ts.isHeritageClause(n)) return n.token === ts.SyntaxKind.ExtendsKeyword ? 'a base class' : SKIP;
  // A type reads nothing at run time; an instantiation expression (`pick<T>`) reads its expression.
  if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return SKIP;
  if (ts.isDecorator(n)) return 'a decorator';
  if (n.kind === ts.SyntaxKind.SuperKeyword || ts.isMetaProperty(n)) return 'super, new.target or import.meta';
  if (n.kind === ts.SyntaxKind.ThisKeyword) return thisRead(ts, n);
  if (valueMember(ts, c.checker, n)) return 'a member of a value: only the private members of this are read';
  const taken = membersTaken(ts, n);
  if (taken) return `${taken} reads the members of a value: only the private members of this are read`;
  return ts.isIdentifier(n) && nameRead(ts, n) ? identifierRead(ts, c, n, root, join) : null;
}
// Whether `n` reads a member of a value (reads): an access on anything but `this` (whose members thisRead judges) or a
// class declaration named by its own name, which classRead judges (a static method of the state file's class called;
// any other class's name fails as an import or a global).
function valueMember(ts, checker, n) {
  if (!(ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) || n.expression.kind === ts.SyntaxKind.ThisKeyword) return false;
  const d = ts.isIdentifier(n.expression) ? nameBinding(ts, checker, n.expression)?.declarations?.[0] : null;
  return !(d && ts.isClassDeclaration(d));
}
// What reads the members of a value without naming one (council round 13, R13-1a: `const { allowAfterCancel } = event`
// and `'force' in event` read what another file set): a destructuring of anything but an object or array literal (a
// declaration, an assignment, a parameter's pattern), the `in` operator (but `#x in`, which inputs judges), a for-of or
// for-in over anything but an array literal, and a spread of anything but a literal. Its wording, or null.
function membersTaken(ts, n) {
  const literal = (e) => Boolean(e) && (ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e));
  const K = ts.SyntaxKind;
  if ((ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) && !ts.isBindingElement(n.parent)) return patternTaken(ts, n.parent, literal);
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken && literal(n.left) && !literal(n.right)) return 'a destructuring';
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.InKeyword && !ts.isPrivateIdentifier(n.left)) return 'the in operator';
  return walkTaken(ts, n, literal);
}
// What a loop or a spread takes members from: a for-of or for-in over anything but an array literal, a spread of
// anything but a literal.
const walkTaken = (ts, n, literal) => {
  if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isArrayLiteralExpression(n.expression)) return `a for-${ts.isForOfStatement(n) ? 'of' : 'in'}`;
  return (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) && !literal(n.expression) ? 'a spread' : null;
};
// What a binding pattern's declaration `d` takes members from: a parameter's argument, or a variable's initializer that
// is no literal.
const patternTaken = (ts, d, literal) => {
  if (ts.isParameter(d)) return 'a destructured parameter';
  return ts.isVariableDeclaration(d) && d.initializer && !literal(d.initializer) ? 'a destructuring' : null;
};
// Why a name read fails (reads), by what it binds: an import (called only: an app function is read in turn, a
// package's is trusted), nothing the checker resolves (but undefined), a global (globalRead), a parameter or local of
// the code read, or a module binding of the code's file (moduleRead).
function identifierRead(ts, c, n, root, join) {
  const raw = nameBinding(ts, c.checker, n);
  const callee = ts.isCallExpression(n.parent) && n.parent.expression === n;
  if (raw && raw.flags & ts.SymbolFlags.Alias) return importRead(ts, c, raw, n, callee, join);
  const d = raw?.declarations?.[0];
  if (!d) return n.text === 'undefined' ? null : 'a name with no declaration the checker resolves';
  if (d.getSourceFile() !== root.getSourceFile()) return globalRead(ts, c.program, d, n);
  if (d !== root && d.pos >= root.pos && d.end <= root.end) return null;
  return moduleRead(ts, c.checker, raw, n, callee, join);
}
// Why an imported binding `raw` read by `n` fails: read as a value; called, an app function is read in turn in its own
// file (moduleRead), one a declaration file of the app declares has no body to read, and any other is judged by the
// module it is imported from (packageRead).
function importRead(ts, c, raw, n, callee, join) {
  if (!callee) return 'an imported binding read as a value';
  const target = c.checker.getAliasedSymbol(raw);
  const d = target?.declarations?.[0];
  if (d && c.app(d)) return ts.isClassDeclaration(d) ? 'an imported class read as a value' : moduleRead(ts, c.checker, target, n, callee, join);
  if (d && c.app(d, { declarations: true })) return 'an imported function whose body the check cannot read (a declaration file)';
  return packageRead(ts, c, raw);
}
// Why a function imported from no file of the app fails, by its import's module (council round 14, SOL-62 and
// acceptance D): a package's passes only when the rule's surface.json lists it in `trustedPackages` (the owner approves
// each: a feature-flag SDK is no more trusted than a flag; the refusal says a package of the app's own never belongs there,
// council round 15, FU-R15-CC-4: a workspace package the compiler did not load as the app's is read only once it does); Node's built-in modules (node:fs, node:os, ...) are outside
// state (the file system, the environment, the clock); a relative module that resolves to no file, or an import the
// check cannot place, fails closed.
function packageRead(ts, c, raw) {
  const decl = (raw.declarations ?? []).map((d) => ts.findAncestor(d, (a) => ts.isImportDeclaration(a) || ts.isImportEqualsDeclaration(a))).find(Boolean);
  const ref = decl && (ts.isImportDeclaration(decl) ? decl.moduleSpecifier : decl.moduleReference?.expression);
  if (!ref || !ts.isStringLiteralLike(ref)) return 'an imported function whose module the check cannot place';
  const spec = ref.text;
  if (/^[./]/.test(spec)) return `an imported function of ${spec}, which resolves to no file of the app`;
  if (isBuiltin(spec)) return `a function of Node's built-in module ${spec}: outside state (the file system, the environment, the clock)`;
  return c.trusted.has(packageOf(spec)) ? null : `a function of the package ${packageOf(spec)}, whose code the check does not read: only a third-party package the owner trusts goes in the rule's surface.json trustedPackages, never a package of the app's own, whose code the check must read`;
}
// Whether a declaration is the app's own code (council round 13, SOL-57), the one test of it every TypeScript reader
// shares: by its file's real path (council round 14, R14-CC-1: with tsconfig's preserveSymlinks a workspace package
// keeps its node_modules path), in the checkout `root`, outside node_modules, neither the library's nor (unless
// `declarations`) a declaration file. (d, { declarations }) => boolean.
function appCode(root, program) {
  const real = realPath(root);
  const inApp = new Map();
  const appFile = (sf) => {
    if (!inApp.has(sf.fileName)) {
      const rel = path.relative(real, realPath(sf.fileName));
      inApp.set(sf.fileName, !program.isSourceFileDefaultLibrary(sf) && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules'));
    }
    return inApp.get(sf.fileName);
  };
  return (d, { declarations = false } = {}) => (declarations || !d.getSourceFile().isDeclarationFile) && appFile(d.getSourceFile());
}
// A file's checkout path, by its real path (a workspace package through its node_modules link is its own folder's).
const realCheckoutPath = (root, file) => checkoutPath(realPath(root), realPath(file));
// Why a global fails: the library's NaN and Infinity, and a library error constructed, pass (an app's .d.ts is no
// library: its globals fail).
const globalRead = (ts, program, d, n) => (program.isSourceFileDefaultLibrary(d.getSourceFile()) && (['NaN', 'Infinity'].includes(n.text) || (ts.isNewExpression(n.parent) && n.parent.expression === n && n.text.endsWith('Error'))) ? null : 'a global');
// Whether an identifier is read as a name (not a member's name, a declaration's, a key or a label); a shorthand
// property's name is a read (or a store), and so is everything under it.
const nameRead = (ts, n) => {
  const p = n.parent;
  return shorthandName(ts, n) || !(p.name === n || p.propertyName === n || p.label === n || (ts.isPropertyAccessExpression(p) && p.name === n));
};
// Why a read of the module binding `symbol` of the code's file (by `n`) fails, or null; a function called or a class
// constructed (or its static method called) is read in turn (`join`), when its file binds it once and neither assigns
// it nor writes a member of it.
function moduleRead(ts, checker, symbol, n, callee, join) {
  const d = symbol.declarations[0];
  const list = ts.isVariableDeclaration(d) ? d.parent : null;
  const top = list ? list.parent?.parent === d.getSourceFile() : d.parent === d.getSourceFile();
  if (!top) return 'a variable outside the code read';
  const constant = Boolean(list && list.flags & ts.NodeFlags.Const);
  if (constant && primitiveLiteral(ts, d.initializer)) return null;
  const fn = ts.isClassDeclaration(d) ? null : functionOf(ts, d, constant);
  if (!ts.isClassDeclaration(d) && !fn) return list ? `a module ${constant ? 'constant holding no primitive literal' : 'variable'}` : 'a module binding';
  const rebound = reboundBy(ts, checker, d.getSourceFile(), symbol);
  if (rebound) return rebound;
  if (ts.isClassDeclaration(d)) return classRead(ts, d, n, join);
  return callee ? (join(fn, n.text), null) : 'a function read as a value';
}
// Why the binding `symbol` of the file `sf` may hold another value or run another body than its one declaration
// (council round 12, R12-1 and C12-3: `forced = () => true`, a second `function forced`, `Order = c`; round 13, R13-2: a
// test stub left in the file, `Policy.allows = () => true`), or null: it has more than one declaration, the file assigns
// it (=, compound, ++/--, a destructuring or for-in/of target; another file cannot assign an imported binding), or the
// file writes a member of it (another file's write of a member the state's file defines fails the reserved-name rule).
function reboundBy(ts, checker, sf, symbol) {
  if (!symbol) return 'a binding the checker cannot resolve';
  const declared = (symbol.declarations ?? []).filter((d) => declaring(ts, d)).length;
  if (declared !== 1) return `a binding declared ${declared} times`;
  const assigned = writeTarget(ts, { through: false, unplaced: false });
  const own = (x) => ts.isIdentifier(x) && nameBinding(ts, checker, x) === symbol;
  if (some(ts, sf, (x) => own(x) && assigned(x))) return 'a binding the file assigns';
  const member = (x) => (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && own(x.expression) && assigned(x);
  return some(ts, sf, member) ? 'a binding a member of which the file writes' : null;
}
// Whether a declaration the checker lists is a declaring statement: in JavaScript it also lists an assignment to a name
// or to a member of it (`Math.max = f`, `hook.label = 'x'`), which declares nothing.
const declaring = (ts, d) => !(ts.isIdentifier(d) || ts.isPropertyAccessExpression(d) || ts.isElementAccessExpression(d) || ts.isBinaryExpression(d));
// The function a module binding is: a function declaration, or a constant's arrow function or function expression.
const functionOf = (ts, d, constant) => (ts.isFunctionDeclaration(d) ? d : constant && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) ? d.initializer : null);
// Why a read of a class of the file fails: constructed, or its static method called, it is read in turn (`join`).
function classRead(ts, d, n, join) {
  const access = ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n ? n.parent : null;
  const method = access && ts.isCallExpression(access.parent) && access.parent.expression === access && d.members.some((m) => ts.isMethodDeclaration(m) && isStatic(ts, m) && ts.isIdentifier(m.name) && m.name.text === access.name.text);
  return (ts.isNewExpression(n.parent) && n.parent.expression === n) || method ? (join(d, n.text), null) : 'a class read as a value';
}
// Why a `this` fails (reads), or null: `this.#x`, a method of its class called, a getter of it read; never `this` passed
// on, or in a function that is no method of a class; in a static member (council round 13, C13-1: there `this` is the
// class, so `this.#on` is state every caller shares, which another file set through a static method) no #private
// member and no write.
function thisRead(ts, n) {
  const cls = thisClass(ts, n);
  const access = ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n ? n.parent : null;
  if (!cls || !access) return cls ? 'this passed on' : 'this in a function that is no method of its class';
  const written = ts.isBinaryExpression(access.parent) && access.parent.left === access && access.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (ts.isPrivateIdentifier(access.name) || written) return staticMember(ts, n, cls) ? 'this in a static member, which is the class: its state is every caller\'s' : null;
  const member = cls.members.find((m) => named(ts, n.getSourceFile(), m)?.getText() === access.name.text && (ts.isGetAccessorDeclaration(m) || ts.isMethodDeclaration(m)));
  const called = ts.isCallExpression(access.parent) && access.parent.expression === access;
  return member && (called || ts.isGetAccessorDeclaration(member)) ? null : 'neither a #private member, a method called nor a getter of the class';
}
// Whether the member of `cls` that `n` is in is static (a static method, accessor or property, or a static block).
const staticMember = (ts, n, cls) => {
  const member = ts.findAncestor(n, (a) => a.parent === cls);
  return Boolean(member) && (ts.isClassStaticBlockDeclaration(member) || isStatic(ts, member));
};
// The class whose member `this` is in (through arrow functions), or null when another function binds it.
function thisClass(ts, n) {
  for (let a = n.parent; a; a = a.parent) {
    if (ts.isArrowFunction(a)) continue;
    if (ts.isClassLike(a)) return a;
    if (ts.isFunctionLike(a) || ts.isClassStaticBlockDeclaration(a) || ts.isPropertyDeclaration(a)) return ts.isClassLike(a.parent) && !ts.isFunctionDeclaration(a) && !ts.isFunctionExpression(a) ? a.parent : null;
  }
  return null;
}
// A primitive literal: a string, number, bigint, boolean or null literal, a template without substitutions, -1.
const primitiveLiteral = (ts, e) => Boolean(e) && (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) || ts.isBigIntLiteral(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind) || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)));
// What runs part of a guarded class's code later, after its caller has read the state (council round 9, SOL-37: an async
// entry point wrote #status after its first await, which the differential test never saw; the model is synchronous): an
// async function, a generator, an await or a yield anywhere in the class. [[node, name]].
function deferred(ts, cls) {
  const out = [];
  const visit = (x) => {
    if (ts.isFunctionLike(x) && ts.canHaveModifiers(x) && ts.getModifiers(x)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) out.push([x, `an async function (${x.name?.getText() ?? 'unnamed'})`]);
    if (ts.isFunctionLike(x) && x.asteriskToken) out.push([x, `a generator (${x.name?.getText() ?? 'unnamed'})`]);
    if (ts.isAwaitExpression(x) || (ts.isForOfStatement(x) && x.awaitModifier)) out.push([x, 'an await']);
    if (ts.isYieldExpression(x)) out.push([x, 'a yield']);
    ts.forEachChild(x, visit);
  };
  visit(cls);
  return out;
}
// What carries a guarded class's #private access out of it (council round 8, SOL-32: a closure returned by an entry
// point, passed to a callback or stored on a global wrote #status from outside): a static block, a function or class made
// inside a member that uses a #private name, and a #private member that runs code taken other than as a direct call.
// [[node, name]].
function escapes(ts, cls) {
  const out = [];
  const code = new Set(cls.members.filter((m) => m.name && ts.isPrivateIdentifier(m.name) && runsCode(ts, m)).map((m) => m.name.text));
  const usesPrivate = (x) => some(ts, x, (c) => ts.isPrivateIdentifier(c));
  for (const m of cls.members) {
    if (ts.isClassStaticBlockDeclaration(m)) {
      out.push([m, 'a static block']);
      continue;
    }
    // The member's own function: itself, or the function a property holds.
    const self = new Set([m, ts.isPropertyDeclaration(m) ? m.initializer : null]);
    const where = m.name?.getText() ?? 'a member';
    const visit = (x) => {
      if (!self.has(x) && (ts.isFunctionLike(x) || ts.isClassLike(x)) && usesPrivate(x)) return out.push([x, `a function inside ${where} that uses a #private name`]);
      if (ts.isPropertyAccessExpression(x) && ts.isPrivateIdentifier(x.name) && code.has(x.name.text) && !(ts.isCallExpression(x.parent) && x.parent.expression === x)) out.push([x, `${x.name.text} taken as a value in ${where}`]);
      ts.forEachChild(x, visit);
    };
    visit(m);
  }
  return out;
}

// Whether a class declares a guarded field or reaches one through a member access.
const holds = (ts, cls, symbols) => some(ts, cls, (n) => (ts.isPropertyAccessExpression(n) || ts.isPropertyDeclaration(n)) && symbols.has(n.name.getText()));
// Whether `node` or a node under it passes `test`: the one walk of "some descendant matches".
const some = (ts, node, test) => test(node) || (ts.forEachChild(node, (c) => some(ts, c, test) || undefined) ?? false);
// A class member that runs code or holds what can: a method, an accessor, a property whose value is no plain value.
const runsCode = (ts, m) => ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m) || (ts.isPropertyDeclaration(m) && m.initializer !== undefined && !plainValue(ts, m.initializer));
// A primitive literal (primitiveLiteral), a regular expression, undefined, or an array of them.
const plainValue = (ts, e) => primitiveLiteral(ts, e) || ts.isRegularExpressionLiteral(e) || (ts.isIdentifier(e) && e.text === 'undefined') || (ts.isArrayLiteralExpression(e) && e.elements.every((x) => plainValue(ts, x)));

// CommonJS's loader by another name (council round 7, R7-CC-2; round 8, R8-CC-1): a name of `loaders` (the pack's:
// require, module) that is the runtime's (`runtime(node)`: no binding of the app's, a shorthand `{ require }` by the
// value it copies), `require` other than the callee of a call, and `module` other than `module.exports` (`const r =
// require`, `require.call`, `module.require`; `process.mainModule` is in the pack's `process` list); and `arguments`
// outside every function but an arrow, which in CommonJS is the module wrapper's (its exports, require and module).
// (node) => whether it is one.
function commonJsLoader(ts, loaders = [], runtime) {
  const names = new Set(loaders);
  const wrapper = (node) => node.text === 'arguments' && !ts.findAncestor(node.parent, (p) => ts.isFunctionLike(p) && !ts.isArrowFunction(p));
  return (node) => {
    if (!(ts.isIdentifier(node) && (names.has(node.text) || wrapper(node)) && isReference(ts, node)) || (ts.isPropertyAssignment(node.parent) && node.parent.name === node) || !runtime(node)) return false;
    if (node.text === 'arguments') return true;
    const access = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent.name.text : null;
    return node.text === 'require' ? !(ts.isCallExpression(node.parent) && node.parent.expression === node) : access !== 'exports';
  };
}

// The load rule (the owner's ruling, round 6, SOL-25): a load whose specifier has a scheme (data:, blob:, a URL: code
// no check reads), and an import() or require() whose specifier is no literal, or a literal naming no relative file,
// built-in module or dependency the app's package.json declares; a member the pack's `process` list names (dlopen,
// mainModule, ...) by its name on any receiver, however taken (`member(node)`: council round 8, R8-CC-1, `const p =
// globalThis.process; p.mainModule`), and the runtime's `process` copied by a shorthand (`{ process }`). The node's
// offending specifier, or null.
function loadRule(ts, config, spec, member, runtime) {
  const pkg = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8'));
    } catch {
      return {};
    }
  })();
  const declared = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {})));
  const processMembers = new Set(spec.process ?? []);
  // A literal specifier's problem: a scheme anywhere; for a dynamic load, no relative file, built-in or dependency.
  const literal = (s, dynamic) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('node:')) return `a load of ${s.slice(0, 40)}`;
    if (!dynamic || /^(\.|\/|node:)/.test(s) || isBuiltin(s) || declared.has(packageOf(s))) return null;
    return `a load of ${s}, which package.json does not declare`;
  };
  return (node) => {
    const name = member(node);
    if (processMembers.has(name)) return `process.${name}`;
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'process' && runtime(node.name)) return 'process copied by { process }';
    const load = loadOf(ts, node);
    if (!('specifier' in load)) return null;
    const { specifier, dynamic } = load;
    if (!literalSpecifier(ts, specifier)) return dynamic ? `a load of a computed specifier (${specifier?.getText().slice(0, 40) ?? 'none'})` : null;
    return literal(specifier.text, dynamic);
  };
}

// The names `n` defines in the state's file `sf`: a top-level class, function or variable, a class's members, a field it
// stores on `this`.
function definedBy(ts, n, sf, target) {
  const topLevel = ts.isVariableDeclaration(n) ? n.parent?.parent?.parent === sf : n.parent === sf;
  if ((ts.isClassLike(n) || ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && topLevel && n.name && ts.isIdentifier(n.name)) return [n.name.text, ...(ts.isClassLike(n) ? classMembers(ts, n, sf) : [])];
  if (ts.isClassLike(n)) return classMembers(ts, n, sf);
  return ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword && target(n) ? [n.name.text] : [];
}
const classMembers = (ts, cls, sf) => cls.members.filter((m) => m.name && !ts.isComputedPropertyName(m.name)).map((m) => m.name.getText(sf));

// The member a node names, the one reader of it for every rule (council round 8, R8-CC-1: an access-only reader missed
// `const { constructor: F } = fn`): a property access (`o.status`), an element access (`o['status']`), and a property a
// destructuring takes (`taken`): a binding element of an object pattern (a parameter's too) or a property of an object
// literal that is an assignment target (`target`). { name, taken } or null; `name` null for a computed key that is no
// literal.
const memberOf = (ts, node, target) => {
  if (ts.isPropertyAccessExpression(node)) return { name: node.name.text, taken: false };
  if (ts.isElementAccessExpression(node)) return { name: literalText(ts, node.argumentExpression), taken: false };
  const key = destructured(ts, node, target);
  if (!key) return null;
  return { name: ts.isComputedPropertyName(key) ? literalText(ts, key.expression) : key.text, taken: true };
};
// The key of a property a destructuring takes, or null.
const destructured = (ts, node, target) => {
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) return node.propertyName ?? node.name;
  return (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent) && target(node.parent) ? node.name : null;
};
// The key expression of a member `node` names by a computed key that is no literal (`o[k]`, `{ [k]: F } = o`), or null.
const computedKey = (ts, node, target) => {
  if (ts.isElementAccessExpression(node)) return literalKey(ts, node.argumentExpression) ? null : node.argumentExpression;
  const key = destructured(ts, node, target);
  return key && ts.isComputedPropertyName(key) && !literalKey(ts, key.expression) ? key.expression : null;
};
const literalText = (ts, e) => (literalKey(ts, e) ? e.text : null);
