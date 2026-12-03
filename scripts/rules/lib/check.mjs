// What every kernel's check shares (lean.mjs, native.mjs): the snapshot of the rule's formal folder, the hash step
// against the lock (closure.mjs lockMismatch, the same comparison the store check makes), the steps run in order, and
// the result when a step stops the check. A kernel adds only its own steps.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ClosureError, lockMismatch, ruleHashes } from './closure.mjs';
import { kernelOf } from './kernels.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';

// A tool the gate runs (a kernel's build or verifier, an adapter, the model), asynchronously (council round 12, follow-up
// 7: a synchronous half-hour step blocked its caller's whole event loop, so one slow proof stopped every other check
// and test beside it): { status, signal, stdout, stderr, error }, as spawnSync gives them. `timeoutSec` is required: a
// step still running then is ended (`killSignal`) and answers error.code ETIMEDOUT; output past `maxBuffer` ends it
// too (ENOBUFS); `input` is written to its stdin.
export function runTool(cmd, args, { timeoutSec, input = null, maxBuffer = 64 * 1024 * 1024, killSignal = 'SIGTERM', cwd, env } = {}) {
  if (!timeoutSec) throw new Error(`runTool(${cmd}) needs a time limit`);
  return new Promise((resolve) => {
    const out = { stdout: [], stderr: [], size: 0 };
    let error = null;
    const child = spawn(cmd, args, { cwd, env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    const stop = (code) => {
      error ??= Object.assign(new Error(`${cmd} ${code === 'ETIMEDOUT' ? `ran past ${timeoutSec} s` : `wrote more than ${maxBuffer} bytes`}`), { code });
      child.kill(killSignal);
    };
    const timer = setTimeout(() => stop('ETIMEDOUT'), timeoutSec * 1000);
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => {
      out.size += chunk.length;
      if (out.size > maxBuffer) return stop('ENOBUFS');
      out[name].push(chunk);
    });
    child.on('error', (e) => (error ??= e));
    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status: error?.code ? null : status, signal, stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8'), error });
    });
  });
}

// A tool run synchronously: only the gate's own parsers (parsed.mjs), deep in its synchronous readers, each held to
// rules.parseTimeoutSec (`timeoutSec`, required).
export function runToolSync(cmd, args, { timeoutSec, maxBuffer = 64 * 1024 * 1024, ...opts } = {}) {
  if (!timeoutSec) throw new Error(`runToolSync(${cmd}) needs a time limit`);
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer, timeout: timeoutSec * 1000, ...opts });
}

// The time limit of one step of a rule's proof check (`rules.verifierTimeoutSec`).
export const verifierTimeout = (config) => setting(config, 'rules.verifierTimeoutSec');

// Copies the formal folder's `taken` entries (files or folders, build output aside) into `<work>/branch`: the files the
// check reads. Any other entry of the folder is ignored and named. Returns { branch, ignored }.
export function snapshot(formal, work, taken) {
  const branch = path.join(work, 'branch');
  for (const name of taken) {
    if (!fs.existsSync(path.join(formal, name))) continue;
    fs.mkdirSync(path.dirname(path.join(branch, name)), { recursive: true });
    fs.cpSync(path.join(formal, name), path.join(branch, name), { recursive: true, filter: (src) => path.basename(src) !== '.lake' });
  }
  const ignored = fs.existsSync(formal) ? fs.readdirSync(formal).filter((n) => !taken.includes(n) && n !== '.lake') : [];
  return { branch, ignored };
}

// The hash step on the check's state `c` ({ tool, branch, spec, adapter, locked }): the kernel's pin present, then the
// statement's closure and the adapter against the lock. `locked` null skips the comparison (the attack suites only).
export function hashStep(c) {
  const pin = kernelOf(c.tool).pin;
  if (!fs.existsSync(path.join(c.branch, pin))) return ['snapshot', `the formal folder has no ${pin}`];
  try {
    const now = ruleHashes({ tool: c.tool, formalDir: c.branch, spec: c.spec, adapterDir: c.adapter });
    c.files = now.files;
    const problem = c.locked === null ? null : lockMismatch(now, c.locked);
    return problem ? ['hash', problem] : null;
  } catch (error) {
    if (error instanceof ClosureError) return ['hash', error.message];
    throw error;
  }
}

// Runs a kernel's steps in order on its state (a step may be asynchronous); the first that fails ends the check.
// Returns { failed, extra } or null.
export async function runSteps(steps, c, names = {}) {
  for (const step of steps) {
    const failed = await step(c);
    if (failed) return { failed: { step: failed[0], detail: failed[1] }, extra: failed[2] ?? {} };
    c.steps.push(...(names[step.name] ?? step.name).split(', '));
  }
  return null;
}

// A check a step stopped: not ok, the step and why, the steps that ran.
export const stopped = (stop, c) => ({ ok: false, failed: stop.failed, theorems: [], goals: '', steps: c.steps, ...stop.extra });
