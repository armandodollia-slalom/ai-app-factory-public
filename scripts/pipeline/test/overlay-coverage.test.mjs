// Every worktree agents run in gets the workspace member's overlay (overlay.mjs copyOverlay): each function under
// scripts/ that adds a git worktree calls copyOverlay after the add, or says why its worktree needs none with a
// comment `// overlay: none (<reason>)`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADD = /(['"])worktree\1\s*,\s*(['"])add\2|\baddWorktree\s*\(/;
// A top-level function: a declaration, or a constant holding an arrow function or a function expression.
const TOP_LEVEL = /^(?:export\s+)?(?:(?:async\s+)?function\*?\s+([\w$]+)|(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>))/;
const NONE = /\/\/ overlay: none \(.+\)/;
const COPY = /\bcopyOverlay\(/;
// git.mjs's addWorktree is the add itself, not a creator.
const DEFINITION = { file: 'pipeline/lib/git.mjs', name: 'addWorktree' };

const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

// The top-level functions of `source`: { name, start, end } in lines (0-based, end exclusive), each starting at the
// comment lines right above it, so a comment there belongs to the function.
function topLevelFunctions(lines) {
  const starts = [];
  lines.forEach((line, i) => {
    const m = TOP_LEVEL.exec(line);
    if (!m) return;
    let start = i;
    while (start > 0 && /^\/\//.test(lines[start - 1])) start--;
    starts.push({ name: m[1] ?? m[2], start, at: i });
  });
  return starts.map((f, k) => ({ ...f, end: starts[k + 1]?.start ?? lines.length }));
}

// The worktree adds of `source` (the file `file`, relative to scripts/) whose top-level function neither calls
// copyOverlay after the add nor carries `// overlay: none (<reason>)`: [`file:line function`].
function overlayOffenders(file, source) {
  const lines = source.split('\n');
  const functions = topLevelFunctions(lines);
  const offenders = [];
  lines.forEach((line, i) => {
    const add = isComment(line) ? -1 : line.search(ADD);
    if (add < 0) return;
    const fn = functions.find((f) => f.start <= i && i < f.end);
    const name = fn?.name ?? '(top level)';
    if (file === DEFINITION.file && name === DEFINITION.name) return;
    if (fn && lines.slice(fn.start, fn.end).some((l) => NONE.test(l))) return;
    const after = [line.slice(add), ...lines.slice(i + 1, fn?.end ?? i + 1).filter((l) => !isComment(l))];
    if (!after.some((l) => COPY.test(l))) offenders.push(`${file}:${i + 1} ${name}`);
  });
  return offenders;
}

function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'test' && e.name !== 'node_modules') sources(p, out);
    } else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

test('the coverage test finds a creator without copyOverlay, and one that calls it before the add', () => {
  const without = [
    "import { addWorktree } from './git.mjs';",
    '',
    '// Makes a worktree.',
    'export function makeOne(root, dir) {',
    "  addWorktree(root, ['-q', dir, 'HEAD']);",
    '  return dir;',
    '}',
  ].join('\n');
  const before = [
    'const other = (x) => x;',
    'export function makeTwo(root, dir) {',
    '  copyOverlay(root, dir);',
    "  git(root, ['worktree', 'add', '--detach', dir, 'HEAD']);",
    '  return dir;',
    '}',
    'function next(root, dir) {',
    '  copyOverlay(root, dir);',
    '}',
  ].join('\n');
  assert.deepEqual(overlayOffenders('a/lib/one.mjs', without), ['a/lib/one.mjs:5 makeOne']);
  assert.deepEqual(overlayOffenders('a/lib/two.mjs', before), ['a/lib/two.mjs:4 makeTwo']);
  const after = before.replace("  copyOverlay(root, dir);\n  git(root, ['worktree', 'add', '--detach', dir, 'HEAD']);", "  git(root, ['worktree', 'add', '--detach', dir, 'HEAD']);\n  copyOverlay(root, dir, { log });");
  assert.deepEqual(overlayOffenders('a/lib/two.mjs', after), []);
  const none = without.replace('// Makes a worktree.', '// Makes a worktree.\n// overlay: none (a scratch checkout no agent runs in)');
  assert.deepEqual(overlayOffenders('a/lib/one.mjs', none), []);
  assert.deepEqual(overlayOffenders('pipeline/lib/git.mjs', "export function addWorktree(root, args) {\n  git(root, ['worktree', 'add', ...args]);\n}"), []);
});

test('every function that adds a worktree copies the overlay into it, or says why not', () => {
  const offenders = sources(SCRIPTS).flatMap((file) => overlayOffenders(path.relative(SCRIPTS, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, [], `worktrees without the overlay (call copyOverlay after the add, or add // overlay: none (<reason>)):\n${offenders.join('\n')}`);
});
