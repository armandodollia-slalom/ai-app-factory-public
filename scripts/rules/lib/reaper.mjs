#!/usr/bin/env node
// Nothing a sandboxed step starts outlives it (council round 3, R3-5; round 5, R5-1), where the sandbox has no process
// namespace of its own (macOS `sandbox-exec`; Linux runs bubblewrap with --unshare-pid, whose namespace ends with the
// step). The step runs as the leader of a process group of its own, and while it runs the user's process table is read,
// one read at a time, POLL_MS after the last one ended (reads never pile up on a loaded machine): every process whose
// parent or group is the step's is the step's, so one that leaves the group (setsid) is still known by the parent it had
// when it started. When the step ends, or this process is told to stop, the group and
// every process of the step still running are killed; when one had left the group and was still running, the step fails
// (exit 125, naming it): the gate fails rather than trust what such a process did. A read of the process table that
// fails fails the step the same way (council round 6, CC-3): what it could not see may still run. stdin, stdout,
// stderr and the exit code pass through.
//
//   node reaper.mjs -- <cmd> <args...>
//
// A process started and gone from its parent between two reads is not seen; it still runs inside the sandbox, which lets
// it write only the step's own folder (removed after the step), reach no network and no service that starts another.
import { execFile, spawn } from 'node:child_process';

const POLL_MS = 200;
const LEFT_RUNNING = 125;

const sep = process.argv.indexOf('--');
const [cmd, ...args] = process.argv.slice(sep + 1);
const child = spawn(cmd, args, { stdio: 'inherit', detached: true });
// The step's processes, by pid, with the time each started (a pid used again is another process).
const known = new Map();

// Why a read of the process table failed (the first such read), or null.
let unreadable = null;
// The process table of this user (a sandboxed step runs as the user): { pid, ppid, pgid, state, start } of each process
// (zombies left out: they run nothing); [] when the read fails, which `unreadable` records.
const table = () => new Promise((resolve) => {
  execFile('ps', ['-U', String(process.getuid()), '-o', 'pid=,ppid=,pgid=,stat=,lstart='], { maxBuffer: 64 * 1024 * 1024 }, (error, out) => {
    if (error) {
      unreadable ??= error.message.split('\n')[0];
      return resolve([]);
    }
    const rows = out.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)).filter(Boolean);
    resolve(rows.map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), state: m[4], start: m[5] })).filter((r) => !r.state.startsWith('Z')));
  });
});

// Adds every process of the step in `rows` to `known` (to a fixed point: a child seen with its parent in the same read).
const track = (rows) => {
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) {
      if (known.has(r.pid) || !(r.pgid === child.pid || known.has(r.ppid))) continue;
      known.set(r.pid, r.start);
      grew = true;
    }
  }
};

const kill = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // gone already
  }
};

let ending = null;
let poller = null;
const poll = async () => {
  track(await table());
  if (!ending) poller = setTimeout(poll, POLL_MS);
};
poller = setTimeout(poll, 0);

// Kills the group and every process of the step still running (by pid and start time: a pid used again is not the
// step's); resolves to those that had left the group.
const reap = () => {
  ending ??= (async () => {
    clearTimeout(poller);
    const rows = await table();
    track(rows);
    const alive = rows.filter((r) => known.get(r.pid) === r.start);
    kill(-child.pid);
    for (const r of alive) kill(r.pid);
    return alive.filter((r) => r.pgid !== child.pid);
  })();
  return ending;
};

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => reap().then(() => process.exit(128 + 15)));
child.on('error', (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(127);
});
child.on('exit', async (code, signal) => {
  const left = await reap();
  if (unreadable) {
    process.stderr.write(`the step's processes could not be read (${unreadable}); its process group was killed, and the step fails: a process it left may still run\n`);
    process.exit(LEFT_RUNNING);
  }
  if (left.length) {
    process.stderr.write(`the step left ${left.length} process(es) running outside its process group (pid ${left.map((r) => r.pid).join(', ')}); they were killed, and the step fails: nothing it starts may outlive it\n`);
    process.exit(LEFT_RUNNING);
  }
  process.exit(code ?? (signal ? 128 + 9 : 1));
});
