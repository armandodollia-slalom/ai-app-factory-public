// The hashes of a rule's meaning (GEN-24, GEN-26), kept in `rules.lock`: `hash`, its statement file, every project file
// the statement imports (transitively) and the toolchain pin that fixes the meaning of the language's own definitions,
// which only the owner's approval changes; and `adapterHash`, every file of the rule's adapter, which the owner approves
// too: a model's adapter in its own review (written by test automation outside any ticket's pull request), a native
// kernel's check with the statement. The rule check and the rule gate fail when either changes. Hashing
// the statement file alone would let a prover change a definition the statement uses and keep the hash (spike GEN-20,
// council round 1, F1). Dependencies are read fail-closed: a line the parser does not understand stops the hash with an
// error that names it, so a dependency is never missed silently (spike council round 3, SOL-13).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KERNELS, STATE_FILE, stripLeanComments } from './kernels.mjs';
import { canonical } from './loads.mjs';
import { sha } from '../../pipeline/lib/util.mjs';

export class ClosureError extends Error {}

// Lean: only plain `import A B` lines are understood. An import with a modifier (`public`, `private`, `meta`, `all`) or a
// `module` header changes what is imported, and any other line naming `import` may add a dependency: each fails closed.
const LEAN_PLAIN = /^\s*import\s+([\w.]+(?:\s+[\w.]+)*)\s*$/;
const LEAN_MODIFIERS = new Set(['all', 'public', 'private', 'meta']);
const LEAN_SUSPECT = /^\s*(?:(?:public|private|meta|all)\s+)*(?:import|module)\b|\bimport\b/;
// Block comments are removed first (stripLeanComments); a nested one leaves a fragment that fails closed below if it names
// `import`.

// The project modules a Lean file imports. Modules outside `dir` are the toolchain's, pinned by `lean-toolchain`.
export function leanImports(file, text) {
  const deps = [];
  stripLeanComments(text).forEach((line, i) => {
    const plain = LEAN_PLAIN.exec(line);
    const names = plain ? plain[1].split(/\s+/) : [];
    if (plain && !names.some((n) => LEAN_MODIFIERS.has(n))) deps.push(...names);
    else if (LEAN_SUSPECT.test(line)) throw new ClosureError(`cannot read the dependency on line ${i + 1} of ${file}: ${JSON.stringify(line.trim())} (only plain \`import A\` lines are understood; failing closed)`);
  });
  return deps;
}

// The rule's required theorems, one per line: `<theorem> <statement>` or `<theorem> not <statement>`.
export const CHECKS_FILE = 'checks.txt';
export const leanPath = (dir, mod) => path.join(dir, ...mod.split('.')) + '.lean';

// The Lean closure: `lean-toolchain`, then the statement's module and every project module it imports, sorted.
function leanClosure(dir, spec) {
  const statement = spec.replace(/\.lean$/, '').split('/').join('.');
  const seen = new Set();
  const visit = (mod) => {
    const file = leanPath(dir, mod);
    if (seen.has(mod) || !fs.existsSync(file)) return;
    seen.add(mod);
    for (const dep of leanImports(path.relative(dir, file), fs.readFileSync(file, 'utf8'))) visit(dep);
  };
  if (!fs.existsSync(leanPath(dir, statement))) throw new ClosureError(`the statement module ${statement} is not in ${dir}`);
  visit(statement);
  // The required theorems (`checks.txt`) are written and approved with the statement, so they are part of its meaning.
  const checks = fs.existsSync(path.join(dir, CHECKS_FILE)) ? [CHECKS_FILE] : [];
  return [KERNELS.lean.pin, ...checks, ...[...seen].sort().map((m) => path.relative(dir, leanPath(dir, m)))];
}

// Every kernel's statement closure: the files, relative to the rule's formal folder, that fix the meaning of the
// statement at `spec` (the rule's `formal.spec`, a path in that folder).
// A native verifier's statement file is self-contained (only the verifier's own library): anything that could bring
// another file's meaning in (its kernel's `native.statementDeny`, searched over the whole text, so a dependency split
// across lines is found too) fails closed. The files: the toolchain pin, the statement and the state fields the rule
// guards (STATE_FILE), which the owner reviews with the statement.
function nativeClosure(tool, dir, spec) {
  // As written and as the compiler reads it (loads.mjs canonical: an escape or a compatibility character spells it too).
  const [text, m] = [fs.readFileSync(path.join(dir, spec), 'utf8')].flatMap((t) => [t, canonical(t)]).map((t) => [t, new RegExp(KERNELS[tool].native.statementDeny.source, 'm').exec(t)]).find(([, found]) => found) ?? [];
  if (m) {
    const line = text.slice(0, m.index).split('\n').length;
    throw new ClosureError(`cannot read the dependency on line ${line} of ${spec}: ${JSON.stringify(text.split('\n')[line - 1].trim())} (the statement may use only the verifier's own library; failing closed)`);
  }
  return [KERNELS[tool].pin, spec, STATE_FILE];
}

export function closureFiles(tool, dir, spec) {
  const k = Object.hasOwn(KERNELS, tool) ? KERNELS[tool] : null;
  if (!k) throw new ClosureError(`no statement closure for the tool "${tool}" (${Object.keys(KERNELS).join(', ')})`);
  const closure = k.native ? (d, s) => nativeClosure(tool, d, s) : leanClosure;
  const files = closure(dir, spec);
  for (const f of files) if (!fs.existsSync(path.join(dir, f))) throw new ClosureError(`${f} is missing from ${dir}`);
  return files;
}

// Every file under `dir`, sorted, the folders in `skip` aside (by default build output: the rule's adapter, hashed as a
// whole, is its sources).
const BUILD_OUTPUT = new Set(['bin', 'obj', 'target', 'node_modules', '.lake', '__pycache__', 'build']);
export function treeFiles(dir, skip = BUILD_OUTPUT) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skip.has(e.name)) walk(r);
      } else out.push(r);
    }
  };
  walk('');
  return out;
}

// The closure hash: { hash, files }. Each file adds `<name>\0<sha256 of its bytes>\n`, in order; the adapter's files are
// named `adapter/<path>`. The same recipe as the spike's spec-hash.py, so its locks stay comparable.
export function closureHash({ tool, formalDir, spec, adapterDir = null }) {
  return closureDigest([...closureFiles(tool, formalDir, spec).map((f) => [f, path.join(formalDir, f)]), ...(adapterDir ? treeFiles(adapterDir).map((f) => [`adapter/${f}`, path.join(adapterDir, f)]) : [])]);
}

// The digest of named files, in order: { hash, files }.
function closureDigest(named) {
  const h = crypto.createHash('sha256');
  for (const [name, file] of named) h.update(`${name}\0${sha(fs.readFileSync(file), 64)}\n`);
  return { hash: h.digest('hex'), files: named.map(([name]) => name) };
}

// A rule's hashes now: `hash` over the statement's closure, `adapterHash` over its adapter (null when it has none), and
// the files of each.
export function ruleHashes({ tool, formalDir, spec, adapterDir = null }) {
  const statement = closureHash({ tool, formalDir, spec });
  const adapter = adapterHash(adapterDir);
  return { hash: statement.hash, files: statement.files, adapterHash: adapter?.hash ?? null, adapterFiles: adapter?.files ?? [] };
}

// An adapter's hash over every file of its folder ({ hash, files }), or null when it has none.
export function adapterHash(adapterDir) {
  const files = adapterDir ? treeFiles(adapterDir) : [];
  return files.length ? closureDigest(files.map((f) => [`adapter/${f}`, path.join(adapterDir, f)])) : null;
}

// Why a rule's hashes now are not the locked ones (`locked`: { hash, adapterHash }), or null. The one comparison the
// store check, the formalising step's approval and every kernel's gate make.
export function lockMismatch(now, locked) {
  if (!locked?.hash) return 'its formal statement has no approved hash';
  if (now.hash !== locked.hash) return `the statement's closure hashes to ${now.hash.slice(0, 12)}, the approved hash is ${locked.hash.slice(0, 12)} (over ${now.files.join(', ')}); only the owner's approval of the new version changes it`;
  if ((now.adapterHash ?? null) === (locked.adapterHash ?? null)) return null;
  if (!locked.adapterHash) return `its adapter (${now.adapterHash.slice(0, 12)}) is not locked in rules.lock: only the owner's approval in its review locks it (factory rules adapter asks for it), never a ticket's change`;
  return now.adapterHash ? `its adapter hashes to ${now.adapterHash.slice(0, 12)}, the locked adapter is ${locked.adapterHash.slice(0, 12)} (over ${now.adapterFiles.join(', ')}); only the owner's approval of the new version changes it` : `its locked adapter (${locked.adapterHash.slice(0, 12)}) is missing`;
}
