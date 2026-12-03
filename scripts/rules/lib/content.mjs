// A toolchain the gate trusts, pinned by its content (council round 3, CC-25): its version text proves nothing, a
// replaced binary prints whatever it likes. `factory rules install-toolchains` records each toolchain folder right after
// installing it (every file's path, size and sha-256, and the version it pins) in RECORD inside the folder; the gate
// verifies the folder against that record before any code the change controls runs, and fails closed on a missing record,
// another pin, or a file changed, added or removed. Code the change controls runs sandboxed (sandbox.mjs), so it cannot
// rewrite a toolchain or its record. A file whose inode, size, change and modification times are the ones recorded is not
// read again: a process that is not root cannot replace a file without changing its change time.
import fs from 'node:fs';
import path from 'node:path';
import { sha } from '../../pipeline/lib/util.mjs';

export const RECORD = '.factory-content.json';

// Every entry of `dir` but the record: path -> { link } for a symbolic link, else { size, ino, mtimeNs, ctimeNs }.
function entries(dir) {
  const out = new Map();
  const walk = (rel) => {
    for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (r === RECORD) continue;
      const abs = path.join(dir, r);
      if (d.isSymbolicLink()) out.set(r, { link: fs.readlinkSync(abs) });
      else if (d.isDirectory()) walk(r);
      else {
        const s = fs.statSync(abs, { bigint: true });
        out.set(r, { size: Number(s.size), ino: String(s.ino), mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs) });
      }
    }
  };
  walk('');
  return out;
}

// Records `dir` as trusted, pinning `pin`, in RECORD inside it or at `at` (a folder the factory does not own, such as the
// system's Go or JDK, keeps its record elsewhere). Returns the record.
export function recordContent(dir, { pin = null, at = path.join(dir, RECORD) } = {}) {
  const files = {};
  for (const [rel, e] of entries(dir)) files[rel] = e.link !== undefined ? e : { ...e, sha: sha(fs.readFileSync(path.join(dir, rel)), 64) };
  const record = { pin, files };
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, `${JSON.stringify(record)}\n`);
  return record;
}

// Why `dir` is not the toolchain its record (`at`) pins, or null. `pin`: the version the rule needs (null: any).
export function contentProblem(dir, { pin = null, at = path.join(dir, RECORD) } = {}) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(at, 'utf8'));
  } catch {
    return `${dir} has no content record (${at === path.join(dir, RECORD) ? RECORD : at}): the gate trusts a toolchain only as \`factory rules install-toolchains\` recorded it`;
  }
  if (pin && record.pin && String(record.pin).trim() !== String(pin).trim()) return `${dir} holds ${record.pin}, not the pinned ${String(pin).trim()}`;
  const now = entries(dir);
  const gone = Object.keys(record.files).find((rel) => !now.has(rel));
  if (gone) return `${path.join(dir, gone)} is gone since the toolchain was recorded`;
  for (const [rel, e] of now) {
    const problem = fileProblem(path.join(dir, rel), e, record.files[rel]);
    if (problem) return problem;
  }
  return null;
}

// Why the file at `abs` (its entry `e` now) is not the one recorded (`was`), or null.
function fileProblem(abs, e, was) {
  if (!was) return `${abs} was added since the toolchain was recorded`;
  if (e.link !== undefined || was.link !== undefined) return e.link === was.link ? null : `${abs} links elsewhere than recorded`;
  // Not read again when nothing about it changed (its inode, size and both times): only root can replace a file so.
  const same = e.size === was.size && e.ino === was.ino && e.mtimeNs === was.mtimeNs && e.ctimeNs === was.ctimeNs;
  return same || (e.size === was.size && sha(fs.readFileSync(abs), 64) === was.sha) ? null : `${abs} is not the file recorded (its content changed)`;
}
