// The command guard: storyGuard.denyCommands denies a pipeline agent's shell command by pattern, matched without regard
// to case against the command as written and with quotes, backslashes and line continuations removed. It matches text:
// a command built when it runs is not seen (the Known limits test).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commandGuard, commandTexts, denyCommandProblems } from '../lib/command-guard.mjs';
import { loadConfig } from '../lib/config.mjs';
import { hookDecision, preToolHook } from './fixtures/workspace-member.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'command-guard-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const config = { root: tmp, storyGuard: { denyCommands: ['\\bfrobnicate\\b', '\\bwidget\\b[^;&|\\n]*--unsafe\\b'] } };
const child = { PIPELINE_CHILD: '1' };
const bash = (command, env = child) => commandGuard(config, { tool_name: 'Bash', tool_input: { command }, cwd: tmp }, env);

test('a pipeline agent\'s shell command that matches an entry is denied, naming the entry', () => {
  assert.match(bash('frobnicate --all'), /Command guard: .*\\bfrobnicate\\b.*storyGuard\.denyCommands/);
  assert.equal(bash('frobnicate --all'), 'Command guard: this command matches `\\bfrobnicate\\b` in storyGuard.denyCommands, which pipeline agents may not run in this repository. Do the work another way, or say in your result why it needs this command, for a person to decide.');
  assert.match(bash('cd src && widget build --unsafe'), /widget/);
  assert.equal(bash('widget build && echo --unsafe-mode-is-off'), null, 'another command of the line');
});

test('case, quotes, backslashes and line continuations do not get past it', () => {
  for (const c of ['FROBNICATE', 'frob""nicate', "fro'b'nicate", 'frob\\nicate', 'widget build \\\n  --unsafe', '"frobnicate"']) assert.ok(bash(c), c);
});

test('an empty $\'\' or $"" string and an empty command substitution do not get past it', () => {
  for (const c of ["frob$''nicate", 'frob$""nicate', 'frob``nicate']) assert.ok(bash(c), c);
});

test('the normalized text drops line continuations, quotes and backslashes, squeezes spaces and tabs, and keeps line breaks', () => {
  assert.deepEqual(commandTexts('a \\\n\t "b"  \'c\'\\d\ne'), ['a \\\n\t "b"  \'c\'\\d\ne', 'a b cd\ne']);
});

test('a line break or a `;` still ends a command: what follows is not the same command', () => {
  assert.equal(bash('widget build\necho --unsafe'), null);
  assert.equal(bash('echo "widget" > a; echo --unsafe'), null);
});

test('a heredoc that writes a script holding the command is matched in its text', () => {
  assert.ok(bash("cat > x.sh <<'EOF'\nfrobnicate\nEOF\nbash x.sh"));
});

test('what the text match does not stop (Known limits)', () => {
  assert.equal(bash('X=frob; ${X}nicate'), null);
  assert.equal(bash('eval "$(printf %s ZnJvYm5pY2F0ZQ== | base64 -d)"'), null);
  assert.equal(bash('frob{nicate,}'), null);
  assert.equal(bash('f(){ frob"$@"; }; f nicate'), null);
  assert.equal(bash('echo frob nicate | tr -d " " | xargs sh -c'), null);
  assert.equal(commandGuard(config, { tool_name: 'Write', tool_input: { file_path: 'x.sh', content: 'frobnicate' } }, child), null);
});

test('people are not bound; every agent CLI\'s shell tool is', () => {
  assert.equal(bash('frobnicate', {}), null);
  assert.ok(commandGuard(config, { tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'frobnicate'] } }, child));
  assert.equal(commandGuard(config, { tool_name: 'Read', tool_input: { file_path: 'frobnicate.md' } }, child), null);
});

test('the default denies nothing', () => {
  assert.equal(commandGuard({ root: tmp, storyGuard: { denyCommands: [] } }, { tool_name: 'Bash', tool_input: { command: 'frobnicate' } }, child), null);
  assert.equal(commandGuard({ root: tmp }, { tool_name: 'Bash', tool_input: { command: 'frobnicate' } }, child), null);
});

test('an entry that is not a regular expression fails the config load, so the hook denies every call', () => {
  assert.deepEqual(denyCommandProblems({ storyGuard: { denyCommands: ['ok', '('] } }), [`storyGuard.denyCommands[1] is not a regular expression: ${(() => { try { new RegExp('(', 'i'); } catch (e) { return e.message; } })()}`]);
  const repo = fs.mkdtempSync(path.join(tmp, 'repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  fs.mkdirSync(path.join(repo, '.factory'));
  fs.writeFileSync(path.join(repo, '.factory', 'config.json'), JSON.stringify({ storyGuard: { denyCommands: ['('] } }));
  assert.throws(() => loadConfig(null, repo), (e) => e.code === 'config' && /storyGuard\.denyCommands\[0\] is not a regular expression/.test(e.message));
  const decision = hookDecision(preToolHook(repo, { tool_name: 'Bash', tool_input: { command: 'ls' } }, { PIPELINE_CHILD: '1' }));
  assert.match(decision?.deny ?? '', /^Factory guard: the settings did not load \(.*storyGuard\.denyCommands\[0\] is not a regular expression/s);
});
