// The test watchdog's thread (temp-preload.mjs stallWatchdog): its own event loop, which a block of the test file's main
// thread does not hold, reads the heartbeat the main thread beats each second. After `limit` seconds without one it ends
// every process the file started (util.mjs killTree, the one walker of a process tree), says so straight to the file
// descriptor (a worker's process.stderr goes through the blocked main thread), naming the file and those processes, and
// ends the file's process.
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { workerData } from 'node:worker_threads';
import { killTree } from '../lib/util.mjs';

const { beat, limit, file, pid } = workerData;
// The process table killTree walks, each row with its command for the message (this read's own ps left out).
const table = () => String(spawnSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,command='], { encoding: 'utf8' }).stdout ?? '')
  .split('\n').map((l) => l.trim().split(/\s+/)).filter((r) => r.length > 3 && !r.slice(3).join(' ').startsWith('ps -A -o'))
  .map((r) => ({ pid: Number(r[0]), ppid: Number(r[1]), row: r.join(' ') }));

setInterval(() => {
  const blocked = Math.floor(Date.now() / 1000) - Atomics.load(beat, 0);
  if (blocked < limit) return;
  let rows = [];
  const tree = new Set(killTree(pid, 'SIGKILL', { list: () => (rows = table()), self: false }));
  const started = rows.filter((r) => r.pid !== pid && tree.has(r.pid)).map((r) => `  ${r.row.slice(0, 200)}`).join('\n');
  writeSync(2, `\n${file}: the test process's event loop has been blocked for ${blocked} s (a synchronous call that does not return: a spawnSync whose child hangs, a regular expression over a large text, a busy loop), so no test timeout can fire; the process is stopped (FACTORY_TEST_STALL_SECONDS: ${limit}). Processes it had started:\n${started || '  none'}\n`);
  process.kill(pid, 'SIGKILL');
}, Math.min(10, limit) * 1000);
