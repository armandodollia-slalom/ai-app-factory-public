// The app's npm dependencies as its lockfile records them (council round 14, SOL-62: the gate checks a `git archive` of
// the change, which has no node_modules, so every declared package failed the import check there while the ticket stage
// passed it; and R14-CC-1: a workspace package is the app's own code, wherever node_modules links it). Read from
// package-lock.json (lockfileVersion 2 or 3, its `packages`): each package by its name, a registry package or a link to
// a folder of the checkout (an npm workspace). Another lockfile (yarn, pnpm) or none records nothing: an import of a
// package then resolves only through an installed node_modules, else fails closed.
import fs from 'node:fs';
import path from 'node:path';

// The package a bare specifier names (`@scope/name/sub` -> `@scope/name`).
export const packageOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

// { links: Map(name -> the linked folder, absolute), packages: Set(name of a registry package) } of the checkout `root`.
export function lockedPackages(root) {
  const out = { links: new Map(), packages: new Set() };
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  } catch {
    return out;
  }
  for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
    const at = key.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const name = key.slice(at + 'node_modules/'.length);
    if (entry?.link && typeof entry.resolved === 'string') out.links.set(name, path.resolve(root, entry.resolved));
    else out.packages.add(name);
  }
  return out;
}
