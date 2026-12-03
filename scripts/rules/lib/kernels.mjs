// The proof kernels a pack can use (`packs/<id>/rules.json` `kernel`), each described once: where its statement and its
// proofs live in a rule's formal folder, its toolchain pin, its toolchain's default folder (`home`, which
// `rules.toolchains.<kernel>` overrides) and how CI installs it there (`ci`), the words that open a proof or cheat the checker (the cheat
// list every step shares: the formalising step's check, the proof stage's scan and the gate), and whether the proof is
// about a model, so differential tests tie it to the code. GEN-29 adds the native verifiers that passed the gate.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeRe, readJson } from '../../pipeline/lib/util.mjs';
import { INSTALL_ROOT } from '../../pipeline/lib/config.mjs';
import { packById } from '../../factory/lib/detect.mjs';
import { canonical, withoutComments } from './loads.mjs';
// Lean source without comments, line by line (the statement's import reader and the cheat scan both read it).
export const stripLeanComments = (text) => text.replace(/\/-[\s\S]*?-\//g, '').split('\n').map((l) => l.split('--')[0]);
// A file without its comments as its compiler reads them, outside the literals (loads.mjs): a `//` in a string is not a
// comment (council round 3, F11).
const stripCComments = (text) => withoutComments(text, 'c').text;
const stripHashComments = (text) => withoutComments(text, 'hash').text;

// Python's dynamic code, one list (the python pack's `surface.reflective`, council round 5, CC-36): the names the surface
// check refuses in every Python file and Nagini's cheat words share it, so the prover's task lists what the gate refuses.
let pythonDynamic = null;
export const PYTHON_DYNAMIC = () => (pythonDynamic ??= packById(INSTALL_ROOT, 'python').rules.surface.reflective);

// The prover build's sandbox on a Linux CI runner.
const BWRAP = 'command -v bwrap >/dev/null || [ "$(uname)" != Linux ] || sudo apt-get install -y -q bubblewrap';

// A native rule's adapter names the shipped code its verifier checks here: { "code": "<path in the checkout>" }.
export const NATIVE_FILE = 'native.json';
// A native rule's formal record of the state fields it guards, [{ "file", "symbol" }]: part of its statement's closure
// (hashed, reviewed and locked with it), and the surface check's input (every write to them in the verified file only).
export const STATE_FILE = 'state.json';

// A rule's guarded state as its records hold it, a list of { file, symbol } (a native rule's formal STATE_FILE, a model
// rule's adapter `surface.json` `state`): the entries, or null when it is not such a list.
export const stateEntries = (state) => (Array.isArray(state) && state.length && state.every((s) => typeof s?.file === 'string' && typeof s?.symbol === 'string') ? state.map(({ file, symbol }) => ({ file, symbol })) : null);

// A native rule's state fields from the folder `dir` (its formal or pending folder), or null when they are missing or
// not a list of { file, symbol }.
export const readState = (dir) => stateEntries(readJson(path.join(dir, STATE_FILE), null));

// The shipped file a native rule's check names (`<adapter>/native.json` `code`), or null when the file is missing, not
// JSON or names none (council round 2, CC-16): the formalising check, the gate and the native check read it here.
export function readNative(adapter) {
  const code = readJson(path.join(adapter, NATIVE_FILE), null)?.code;
  return typeof code === 'string' && code.trim() ? code : null;
}

// The vacuity classes of the cheat list: each kernel lists the ones its checker would accept with exit 0 (council round
// 1, F2). A literal false precondition proves the function vacuously (the locked check refuses any other contradiction,
// since it must call the function and establish its precondition, or the checker's own feasibility check does).
// A pattern of a cheat list, with the words its task shows the agents (`cheatLabels`); the gate reports the pattern.
const named = (re, label) => Object.assign(re, { label });
const FALSE_PRECONDITION = named(/(^|[^A-Za-z0-9_])(requires|pre)(_redundantly)?\s*\(?\s*false(?![A-Za-z0-9_])/i, 'a literal false precondition (requires false)');
// Termination (council round 2, F10). A verifier that proves partial correctness accepts a function that never returns,
// whatever it ensures; the shipped code can then catch the error that ends it at run time (a stack overflow, memory
// exhausted) and do what the proof says it never does. Where the verifier does not check termination by itself, the
// cheat list requires a termination measure the verifier checks (`unmeasured`), or refuses what it cannot check.
// Lines of `text` whose code (`lines`, 1-based) has no termination measure (`measure`) in the specification lines
// right above it.
const SPEC_LINE = /^(\/\/|\/\*|\*|@|ghost\b|pure\b|decreases\b|requires\b|ensures\b|preserves\b|invariant\b|trusted\b|opaque\b)/;
export function unmeasuredLines(text, lines, measure) {
  const all = text.split('\n');
  const measured = (n) => {
    for (let j = n - 2; j >= 0; j--) {
      const line = all[j].trim();
      if (!line || !SPEC_LINE.test(line)) return false;
      if (measure.test(line)) return true;
    }
    return false;
  };
  return lines.filter((n) => !measured(n));
}
// Whether a line of `code` that `header` matches (a function or a loop) has no termination measure (`measure`) in the
// specification lines right above it. The kernels whose annotation code lives in comments (Gobra's ghost functions) read
// it here; the code itself is read from its parse (parsed.mjs).
export const unmeasured = (code, header, measure = /\bdecreas(es|ing)\b/) => unmeasuredLines(code, code.split('\n').flatMap((l, i) => (header.test(l) ? [i + 1] : [])), measure).length > 0;

// Files beside a native rule's verified code (`code`, a checkout path) that the build or the import would use with it or
// in its place, though the verifier never reads them (council round 4, R4-3 and the trust audit): `files` the checkout's.
const beside = (code, files, test) => files.filter((f) => path.posix.dirname(f) === path.posix.dirname(code) && f !== code && test(path.posix.basename(f)));
// A file's name without its folder and extension: a module's name (`spec.py` is `spec`).
export const stemOf = (code) => path.posix.basename(code, path.posix.extname(code));
// Go builds every file of the package's folder: assembly, C (cgo) and object files the verified file can call into.
const GO_FOREIGN = /\.(s|S|sx|c|h|cc|cpp|cxx|hh|hpp|hxx|m|f|F|for|f90|swig|swigcxx|syso)$/;
const goShadows = (code, files) => beside(code, files, (b) => GO_FOREIGN.test(b));
// Cargo runs a crate's build script before it compiles the crate: it can rewrite the verified file or link other code.
const rustShadows = (code, files) => {
  const dirs = [];
  for (let d = path.posix.dirname(code); d !== '.' && d !== '/'; d = path.posix.dirname(d)) dirs.push(d);
  dirs.push('.');
  const crate = dirs.find((d) => files.includes(d === '.' ? 'Cargo.toml' : `${d}/Cargo.toml`));
  return crate === undefined ? [] : files.filter((f) => f === (crate === '.' ? 'build.rs' : `${crate}/build.rs`));
};

// A native rule's shipped code runs with the modules it loads (council round 5, R5-4; round 6, C6-D): at run time its
// import of each (the verified module itself, the statement's, the verifier's contract library) must resolve to the file
// the gate checked. So the statement's file sits beside the verified file, byte for byte the approved one, and no other
// file that the run-time lookup could load as one of those modules may exist anywhere in the app's sources
// (`native.runtimeFiles(code, text)`: a pattern over checkout paths, in each language's own lookup). Go needs none: its
// package is the folder, and goShadows reads it.
// Where a native rule's verified file `code` (a checkout path) loads its statement from when it runs: beside it, under
// the statement's file name. The approval writes the copy there and the gate checks it there (CC-2).
// The macros the verified Rust file may call (council round 13, SOL-55: `option_env!("SHOP_ALLOW_REOPEN")`, set by a
// `.cargo/config.toml` [env] entry, made a build-time flag Verus proved only one value of): `verus!` and vstd's own.
// Any other `name!(...)` (env!, option_env!, include_str!, file!, a crate's macro) fails at the shipped step.
const VERUS_MACROS = ['verus', 'seq', 'set', 'map', 'calc', 'proof', 'proof_decl', 'assert_by_contradiction', 'assert_seqs_equal', 'assert_sets_equal', 'assert_maps_equal', 'decreases_to', 'atomic_with_ghost', 'struct_with_invariants', 'state_machine', 'tokenized_state_machine'];
// A pack's conditional compilation (its rules.json `surface.conditional.patterns`, the one definition every check of
// it reads: council round 14, FU-R14-1, the kernel's own copy disagreed on #[cfg(test)] and cfg![...]), as one pattern.
const packConditional = (id) => new RegExp((packById(INSTALL_ROOT, id)?.rules?.surface?.conditional?.patterns ?? []).join('|'));
export const runtimeCopyOf = (code, tool) => (KERNELS[tool]?.native ? path.posix.join(path.posix.dirname(code), KERNELS[tool].spec) : null);
const moduleNames = (code, k) => [stemOf(code), stemOf(k.spec)].map(escapeRe).join('|');
// The source forms a Python module of a name takes in its folder `dir` (a pattern, '' or ending in /): a file, and
// (`folder`) a package folder. Its compiled forms (bytecode, an extension module, a cached file) fail first, at the
// `compiled` step, wherever they are (the pack's surface.compiled).
const pythonForms = (names, dir = '', folder = true) => `(${dir}(${names})(\\.py${folder ? '|/.+\\.py' : ''}))`;
// Python finds a top-level module (the statement `spec`, the contract library) wherever the path leads, so anywhere in
// the app. The verified module is imported by its dotted path (src.order.code), which any folder holding that path
// could answer once on the path, and a module file of a parent package's name (src/order.py) beats the package's
// namespace folder (council round 7, C7-A), and a regular package of a parent's name under another folder (put first on
// the path at run time) answers `from src.order import code` with its own attribute: so the verified module's every
// form under its path, a module form of each parent package, anywhere in the app, and a parent package's `__init__`
// anywhere but its own place. The verified import name resolves to one file.
const pythonLoads = (code) => {
  const parts = code.replace(/\.py$/, '').split('/');
  const global = [stemOf(KERNELS.nagini.spec), ...PYTHON_DYNAMIC().imports.contracts].map(escapeRe).join('|');
  const under = (n) => parts.slice(0, n).map((p) => `${escapeRe(p)}/`).join('');
  const parents = parts.slice(0, -1).map((p, i) => pythonForms(escapeRe(p), under(i), false));
  const inits = parts.slice(0, -1).map((p, i) => pythonForms('__init__', under(i + 1), false));
  const anywhere = [pythonForms(global), pythonForms(escapeRe(parts.at(-1)), under(parts.length - 1)), ...parents];
  return new RegExp(`(^|/)(${anywhere.join('|')})$${inits.length ? `|^.+/(${inits.join('|')})$` : ''}`);
};
// The package a Java file declares (its first `package` line, comments dropped as the compiler reads them, a `/*` in a
// string included: council round 10, R10-CC-3; spaces around the dots allowed), or undefined: the one reader of it.
export const javaPackage = (text) => /^\s*package\s+([\w$]+(?:\s*\.\s*[\w$]+)*)/m.exec(stripCComments(text))?.[1].replace(/\s+/g, '');
// Java loads a class by its package and name, from source (a compiled class fails first, at the `compiled` step).
const javaClasses = (code, text, names) => {
  const pkg = javaPackage(text)?.replace(/\./g, '/');
  return new RegExp(`(^|/)${pkg ? `${escapeRe(pkg)}/` : ''}(${names})\\.java$`);
};

// What the language's own parse refuses in a native rule's files (parsed.mjs), each in the words the gate reports and
// the prover's and formaliser's tasks list (cheatLabels), next to the kernel's word list: one list per kernel, each
// rule in one of them (council round 4, CC-28).
export const PARSED = {
  nagini: {
    encoding: 'a source encoding other than UTF-8',
    while: 'a while loop (Nagini does not check termination; iterate over a finite collection)',
    recursion: 'a function that calls itself or one defined after it (Nagini does not check termination)',
    ending: 'a catch of what ends a function that never returns (RecursionError, MemoryError, RuntimeError, Exception, BaseException, a bare except)',
    arithmetic: 'in the shipped code, //, % or divmod by anything but a positive integer literal (Nagini divides like Viper, Euclidean; Python floors)',
    dunder: 'a dunder attribute (`(7).__floordiv__(n)`, `x.__code__`: the same operation by another name, or what the code is made of)',
    import: 'an import of a module the pack does not allow (packs/python/rules.json surface.reflective.imports: the standard-library modules and attributes it lists, the rule\'s own files and the contract library)',
  },
  openjml: {
    ending: 'a catch of an Error or Throwable (what ends a method that never returns)',
    recursion: 'a method that calls itself or one declared after it (OpenJML checks no termination of a recursive call)',
    loop: 'a loop without a termination measure (loop_decreases)',
    native: 'in the shipped code, a native method (its body is not in the verified file; OpenJML assumes its contract)',
    bodyless: 'in the shipped code, a method without a body (abstract, or an interface\'s: the code that runs is elsewhere)',
    open: 'in the shipped code, a class that is not final (a subclass elsewhere could override what was verified)',
  },
  gobra: {
    defined: 'a defined integer type in the verified file (Gobra checks overflow on the built-in integer types only)',
    unmeasured: 'a function or a loop of the verified file without a termination measure (decreases)',
    bodyless: 'a function of the verified file without a body (assembly or a linked symbol, whose contract Gobra assumes)',
    foreign: 'a //go: directive or import "C" in the verified file (code Go does not compile from it)',
  },
};

// The verified file configuring its own verifier, or the arithmetic it is checked in (council round 2, N1, N2): the gate's
// own flags are the only flags, and every kernel checks integer overflow in the code's own arithmetic.
// OpenJML's own annotations that skip a check or set its options and arithmetic in the file: refused by their last name,
// in any package and any case, in the code (javac's parse, parsed.mjs) and in the JML comments (this pattern).
export const OPENJML_OPTIONS = ['SkipEsc', 'SkipRac', 'Options', 'CodeBigintMath', 'CodeJavaMath', 'CodeSafeMath', 'SpecBigintMath', 'SpecJavaMath', 'SpecSafeMath', 'NonNullByDefault', 'NullableByDefault'];
const OPENJML_IN_FILE = new RegExp(`@\\s*(?:org\\.jmlspecs\\.annotation\\.)?(?:${OPENJML_OPTIONS.join('|')})\\b|(^|[^A-Za-z0-9_])(?:code|spec)_(?:bigint|java|safe)_math\\b|(^|[^A-Za-z0-9_])(?:non_null|nullable)_by_default\\b`, 'i');
export const OPENJML_IN_FILE_LABEL = 'an in-file verifier option, arithmetic mode, nullness default or skipped check (@Options, @CodeBigintMath, code_java_math, @SkipEsc, ...): the gate\'s own flags are the only flags';
// Verus attributes that do not weaken what is checked (performance, proof style); any other is refused.
const VERUS_SOUND_ATTRIBUTES = new Set(['opaque', 'inline', 'spinoff_prover', 'rlimit', 'nonlinear', 'integer_ring', 'bit_vector', 'loop_isolation', 'ext_equal', 'type_invariant', 'reject_recursive_types', 'truncate', 'verify']);
export const verusAttributes = (code) => [...code.matchAll(/#!?\[\s*(?:cfg_attr\s*\([^,]*,\s*)?verifier\s*(?:::|\()\s*(\w+)/g)].map((m) => m[1]).filter((a) => !VERUS_SOUND_ATTRIBUTES.has(a));

export const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../gate');

export const KERNELS = {
  lean: {
    label: 'Lean 4 model with differential tests',
    spec: 'Rule/Spec.lean',
    proofs: 'Rule/Proofs.lean',
    pin: 'lean-toolchain',
    home: '~/.elan',
    // An open proof, a declared axiom and the escape hatches that trust something other than the kernel.
    open: ['sorry'],
    cheats: ['sorry', 'axiom', 'admit', 'native_decide', 'implemented_by', 'extern'],
    stripComments: (text) => stripLeanComments(text).join('\n'),
    // CI (`factory rules install-toolchains`, toolchain.mjs installLines): `{home}` is `rules.toolchains.<kernel>` and
    // `{pins}` every rule's pin file of this kernel; a line with `{pin}` runs once for each pinned version the rules
    // use, installing it into `{dir}`, its own folder under the home (pinDir). Here: elan with every pinned toolchain
    // the store's rules use, and the sandbox of the prover build (bubblewrap on Linux; macOS has sandbox-exec).
    ci: [
      BWRAP,
      '[ -x "{home}/bin/elan" ] || curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh | ELAN_HOME="{home}" sh -s -- -y --no-modify-path --default-toolchain none',
      'ELAN_HOME="{home}" "{home}/bin/elan" toolchain install "{pin}"',
    ],
  },
  // The native verifiers: a proof about the shipped code itself, so no model and no differential test (native.mjs). The
  // gate assembles the statement, the proofs, the shipped code and the rule's locked check, and runs `verify`; the cheat
  // list holds the escape hatches each checker would accept (only Verus has a no-cheating mode of its own). The statement
  // is self-contained (closure.mjs): `native.statementDeny` matches anything that could bring another file's meaning in.
  verus: {
    label: 'Verus (proofs about the shipped Rust code)',
    spec: 'spec.rs',
    proofs: 'proofs.rs',
    pin: 'verus-version',
    home: '~/.verus',
    open: ['admit', 'assume'],
    // Verus checks termination itself (proof functions, and exec loops and recursion unless an attribute allows none),
    // and integer overflow. Its documented escape hatches: assume and admit, external bodies and specifications
    // (`external`, `external_body`, `external_fn_specification`, `assume_specification`), uninterpreted and axiom
    // functions, and `unsafe` code it does not verify.
    cheats: ['admit', 'assume', 'external_body', 'external', 'assume_specification', 'uninterp', 'unforgeable', 'axiom', 'unsafe', 'exec_allows_no_decreases_clause', FALSE_PRECONDITION, { label: 'a verifier attribute that is not one of the sound ones (the gate\'s own flags are the only flags)', find: (code) => verusAttributes(code).length > 0 }],
    stripComments: stripCComments,
    native: { statementDeny: /\b(mod\s+\w+\s*;|use\s+(crate|super|self)::|include!|#\s*\[\s*path\b)/, runtimeFiles: () => new RegExp(`(^|/)${escapeRe(stemOf(KERNELS.verus.spec))}(\\.rs|/mod\\.rs)$`), code: 'code.rs', adapter: ['main.rs', 'check.rs'], verify: [['{home}/verus', '--no-cheating', 'main.rs']], ok: /verification results:: \d+ verified, 0 errors/, obligation: /error(?:\[\w+\])?: (?<clause>[^\n]+)\n\s*--> (?<file>[^:\n]+):(?<line>\d+)/g, shadows: rustShadows, isolation: 'sandbox', sandbox: { keep: ['RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_HOME'], readable: ['.rustup', '.cargo'] }, get conditional() { return packConditional('rust'); }, macros: VERUS_MACROS, macrosSaid: 'verus! and vstd\'s macros' },
    // The pinned Verus release (Linux x86-64 build) into its home, then the Rust toolchain that release names.
    ci: [
      BWRAP,
      '[ -x "{dir}/verus" ] || (curl -sSfL "https://github.com/verus-lang/verus/releases/download/release/{pin}/verus-{pin}-x86-linux.zip" -o /tmp/verus.zip && rm -rf /tmp/verus && unzip -q /tmp/verus.zip -d /tmp/verus && mkdir -p "{dir}" && cp -R /tmp/verus/verus-x86-linux/. "{dir}/")',
      `tc=$(node -e 'console.log(require(process.argv[1]).verus.toolchain.split(" ")[0])' "{dir}/version.json"); command -v rustup >/dev/null || curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --default-toolchain none; "$(command -v rustup || echo "$HOME/.cargo/bin/rustup")" toolchain install --profile minimal "$tc"`,
    ],
  },
  gobra: {
    label: 'Gobra (proofs about the shipped Go code)',
    spec: 'spec.go',
    proofs: 'proofs.go',
    pin: 'gobra-image',
    home: '~/.gobra',
    open: ['assume'],
    // Its documented escape hatches: assume, inhale and exhale, a `trusted` member, a wildcard termination measure
    // (`decreases _`, assumed: a lemma that recurses forever then proves anything) or a conditional one (`decreases n
    // if c`, assumed where `c` is false), and the `unsafe` package. Gobra itself requires a termination measure on every
    // ghost or pure member and checks it; integer overflow it checks only with `--overflow`, which the gate passes.
    // Termination: Gobra checks it only where a measure is written, so every function and loop of the shipped code has one.
    cheats: ['assume', 'inhale', 'exhale', 'trusted', 'unsafe', named(/decreases\s+_(?![A-Za-z0-9])/, 'a wildcard termination measure (decreases _)'), named(/decreases[^\n]*\sif\s/, 'a conditional termination measure (decreases ... if ...)'), FALSE_PRECONDITION, { label: 'a ghost function (in its // @ annotation comment) without a termination measure (decreases)', find: (code) => unmeasured(code, /^\s*\/\/\s*@\s*(ghost\s+)?(pure\s+)?func\b/), only: 'code' }, { label: 'an in-file verifier option (// ##(...)): the gate\'s own flags are the only flags', find: (code) => /##\s*\(/.test(code) }],
    stripComments: (text) => text,
    native: { statementDeny: /^\s*import\b|@\s*import\b/, runtimeFiles: null, code: 'code.go', adapter: ['check.go'], verify: [['{home}/gobra', '--overflow', '-i', '{crate}/spec.go', '{crate}/code.go', '{crate}/proofs.go', '{crate}/check.go']], ok: /Gobra found 0 errors/, obligation: /(?<file>[^\s:<>]+\.go):(?<line>\d+):\d+(?:>|:error:) (?<clause>[^\n]+)/g, shadows: goShadows, isolation: 'container', sandbox: { keep: ['DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY'] }, conditional: /^\s*\/\/(go:build|\s*\+build)/m },
    ci: ['mkdir -p "{dir}" && cp "$FACTORY_HOME/scripts/rules/gate/gobra/gobra" "{dir}/" && printf \'%s\\n\' "{pin}" > "{dir}/gobra-image" && docker pull "{pin}"'],
  },
  nagini: {
    label: 'Nagini (proofs about the shipped Python code)',
    spec: 'spec.py',
    proofs: 'proofs.py',
    pin: 'nagini-version',
    home: '~/.nagini',
    open: ['Assume'],
    // Nagini checks no termination of a function: a recursive function, or a loop in a proof, proves anything. Its
    // documented escape hatches: Assume, Inhale and Exhale, a ContractOnly function; and Python's dynamic code
    // (`eval`, `exec`, `setattr`, `globals`, `__dict__`), which no verifier models.
    get cheats() {
      return ['Assume', 'ContractOnly', 'Inhale', 'Exhale', ...PYTHON_DYNAMIC().blanket, ...PYTHON_DYNAMIC().stores, named(/Requires\(\s*False\s*\)/, 'a literal false precondition (Requires(False))')];
    },
    stripComments: stripHashComments,
    // Nagini verifies the bodies of the module it is given only (imports are trusted by their contracts): every module runs.
    native: { get statementDeny() { return new RegExp(`^\\s*(import|from)\\b(?![\\s\\\\]*(${PYTHON_DYNAMIC().imports.contracts.map(escapeRe).join('|')})\\b)`); }, runtimeFiles: (code) => pythonLoads(code), code: 'code.py', adapter: ['check.py'], verify: [['{home}/bin/nagini', 'code.py'], ['{home}/bin/nagini', 'proofs.py'], ['{home}/bin/nagini', 'check.py']], ok: /Verification successful/, obligation: /(?<clause>[^\n]+?) \((?<file>[\w./-]+\.py)@(?<line>\d+)\.\d+(?:--\d+\.\d+)?\)/g, isolation: 'sandbox', sandbox: { keep: ['JAVA_HOME', 'Z3_EXE'], interpreter: 'python' } },
    ci: [BWRAP, '[ -x "{dir}/bin/nagini" ] || (python3 -m venv "{dir}" && "{dir}/bin/pip" install -q "nagini=={pin}" z3-solver)'],
  },
  openjml: {
    label: 'OpenJML (proofs about the shipped Java code)',
    spec: 'Spec.java',
    proofs: 'Proofs.java',
    pin: 'openjml-version',
    home: '~/.openjml',
    open: ['assume'],
    // OpenJML accepts with exit 0 a contradictory class invariant or precondition (`static invariant false`, `requires
    // false`) and a lemma that never terminates (it checks partial correctness): each proves everything vacuously. The
    // class-level clauses the checker assumes (`invariant`, `initially`, `constraint`), a method that may diverge, and a
    // literal false precondition are refused here; `--check-feasibility=all` makes the checker itself refuse any other
    // (a program point no path reaches fails).
    // Its documented escape hatches besides: skipped proofs (`@SkipEsc`, `@SkipRac`, `nowarn`), axioms, options set in the
    // code (`@Options`, which can switch a check off), unbounded code arithmetic (`@CodeBigintMath`,
    // `code_bigint_math`: the code then overflows where the proof says it does not) and a relational representation
    // (`\such_that`, which may be unsatisfiable). The gate runs it with arithmetic failures as errors.
    cheats: ['assume', 'axiom', 'nowarn', 'invariant', 'initially', 'constraint', { label: OPENJML_IN_FILE_LABEL, find: (code) => OPENJML_IN_FILE.test(code) }, named(/\\such_that/, 'a represents clause with \\such_that'), named(/(^|[^A-Za-z0-9_])diverges(_redundantly)?\s+(?!false\b)/, 'a diverges clause other than diverges false'), FALSE_PRECONDITION],
    stripComments: (text) => text,
    native: { statementDeny: /^\s*import\b|\bClass\.forName\b/, runtimeFiles: (code, text) => javaClasses(code, text, moduleNames(code, KERNELS.openjml)), code: 'Order.java', adapter: ['Check.java'], verify: [['{home}/openjml', '--esc', '--check-feasibility=all', '--arithmetic-failure=hard', '--code-math=safe', 'Spec.java', 'Order.java', 'Proofs.java', 'Check.java']], ok: /^(?![\s\S]*\b(verify|error):)/, obligation: /(?<file>[\w./-]+\.java):(?<line>\d+): (?:verify|error): (?<clause>[^\n]+)/g, isolation: 'sandbox', sandbox: { keep: ['JAVA_HOME'] } },
    ci: [BWRAP, '[ -x "{dir}/openjml" ] || (v=$(printf %s "{pin}" | cut -d" " -f2); curl -sSfL "https://github.com/OpenJML/OpenJML/releases/download/$v/openjml-ubuntu-24.04-$v.zip" -o /tmp/openjml.zip && unzip -q -o /tmp/openjml.zip -d "{dir}")'],
  },
};

// Whether a kernel's proof is about a model (so differential tests tie it to the code): exactly the kernels that are not
// native verifiers, one fact (council round 2, CC-19).
for (const k of Object.values(KERNELS)) k.model = !k.native;

export function kernelOf(tool) {
  const k = KERNELS[tool];
  if (!k) throw new Error(`no proof kernel "${tool}" (${Object.keys(KERNELS).join(', ')})`);
  return k;
}

// The harness's pin of a kernel's toolchain: a formalisation uses it, so an agent never picks the language version.
export const harnessPin = (tool) => path.join(HARNESS_DIR, tool, kernelOf(tool).pin);

// What the gate refuses on `tool`, in words for the prover's and formaliser's tasks: the same list the gate scans with.
export const cheatLabels = (tool) => [...kernelOf(tool).cheats.map((w) => (typeof w === 'string' ? `\`${w}\`` : w.label)), ...Object.values(PARSED[tool] ?? {})];

// The task section that lists them (`where`: where the list applies, say "anywhere but the open proofs").
export const cheatSection = (tool, where) => ['', `## What the gate refuses on ${tool}`, '', `The gate scans ${where} for each of these and fails the rule on any (the gate's own list):`, '', ...cheatLabels(tool).map((l) => `- ${l}`)];

// The cheats of `list` that `text` uses (a file of the rule's `role`; `context`, the other files the gate gives the
// checker), each once, in list order. Each is looked for in the file without its comments, as written and as the
// compilers read it (council round 3, F11: loads.mjs canonical, every unicode escape decoded, formatting characters
// dropped, NFKC), so a refused word is refused however a compiler lets it be spelled. A word matches in any case,
// qualified or not, and with any `_` suffix (`@org.jmlspecs.annotation.SkipEsc`, `assume_redundantly`); a pattern
// matches as it is; a check `{ label, find(code, context), only }` applies when `find` is true, and only to the file of
// the role `only` names (`role`: 'proofs', 'code', 'spec' or 'check') when it names one. The gate also reads the code's
// own parse (parsed.mjs).
export function wordsUsed(tool, text, list = kernelOf(tool).cheats, role = null, context = []) {
  const strip = kernelOf(tool).stripComments;
  const views = [[text, context], [canonical(text), context.map(canonical)]].map(([t, ctx]) => [strip(t), ctx]);
  const applies = (w, code, ctx) => {
    if (w instanceof RegExp) return w.test(code);
    if (typeof w === 'object') return (!w.only || w.only === role) && w.find(code, ctx);
    return new RegExp(`(^|[^A-Za-z0-9_])${w}(?![A-Za-z0-9])`, 'i').test(code);
  };
  return list.filter((w) => views.some(([code, ctx]) => applies(w, code, ctx))).map((w) => (w instanceof RegExp ? w.source : (w.label ?? w)));
}

// The required theorems of a Lean rule (`checks.txt`): [{ theorem, statement, negated }]. A line that is not
// `<theorem> [not] <statement>` (after `#` comments) is an error that names it.
export function parseChecks(text) {
  return String(text)
    .split('\n')
    .map((l, i) => [l.replace(/#.*$/, '').trim(), i + 1])
    .filter(([l]) => l)
    .map(([l, n]) => {
      const m = /^(\S+)\s+(not\s+)?(\S+)$/.exec(l);
      if (!m) throw new Error(`checks.txt line ${n} is not "<theorem> [not] <statement>": ${l}`);
      return { theorem: m[1], statement: m[3], negated: Boolean(m[2]) };
    });
}

export const readIfExists = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
