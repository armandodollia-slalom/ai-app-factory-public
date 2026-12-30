// Loaded into every Node process of a test run (scripts/pipeline/test/run.mjs puts it in NODE_OPTIONS): each test file's
// process gets a temp directory of its own (TMPDIR, TMP and TEMP point into it, so os.tmpdir() and every child process it
// starts use it) and removes it when it exits, passed or failed. The run's registry lists every such directory, so the
// runner removes what a killed process left. The test files' children inherit the variables and do nothing here.
// FACTORY_TEST_KEEP_TMP=1 keeps the directories, to find which tests leave files behind.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

// The agent CLIs run.mjs puts a stand-in for first on PATH (it answers a version probe: not installed). Every CLI the
// factory runs (models.pool) or probes (the interview) is here (test-temp.test.mjs checks it).
export const AGENT_CLIS = ['claude', 'codex', 'copilot', 'gemini', 'cursor', 'cursor-agent'];

// How long a test file's event loop may stay blocked before the watchdog ends it (stallWatchdog).
const STALL_SECONDS = 900;

const context = process.env.NODE_TEST_CONTEXT ?? '';
const registry = process.env.FACTORY_TEST_TMP_REGISTRY;
if (registry && context.startsWith('child') && !process.env.FACTORY_TEST_TMP_FILE) {
  // Directly in the temp folder, with a short name: macOS caps unix socket paths (the language-server daemons' sockets
  // live under the temp dir) at 104 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft'));
  const entry = path.join(registry, path.basename(dir));
  fs.writeFileSync(entry, `${dir}\n${process.argv[1] ?? ''}\n`);
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = dir;
  process.env.FACTORY_TEST_TMP_FILE = dir;
  // The test file the launcher's guard names when a test (or a process it started) launches an agent without a fake.
  const testFile = process.argv[1] ?? '';
  process.env.FACTORY_TEST_FILE = testFile;
  stallWatchdog(testFile);
  // Tests that block on the commands they run, back to back, never let the heartbeat beat: a turn of the event loop before
  // each one makes the limit count for one test, not for the whole file.
  const { beforeEach } = await import('node:test');
  beforeEach(() => new Promise((resolve) => setTimeout(resolve, 10)));
  if (process.env.FACTORY_TEST_KEEP_TMP !== '1') {
    process.on('exit', () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        fs.rmSync(entry, { force: true });
      } catch {
        // a file a background process still holds open (Windows): the runner removes it at the end
      }
    });
  }
}

// A test file whose event loop stays blocked (a synchronous call that does not return: a spawnSync whose child hangs, a
// regular expression backtracking over a large text, a busy loop) runs past its tests' timeouts, which need the event
// loop, and past the SIGTERM a `timeout` sends (council round 10, the acceptance seat's FU-R10-3: a run spun at full CPU
// for 33 minutes). A worker thread, whose own event loop the block does not hold, watches a heartbeat the main thread
// beats each second: after FACTORY_TEST_STALL_SECONDS (900 by default, above the longest synchronous step a test takes:
// the gate's CLI on a native verifier) without one, it says so, names the file and the processes it started, and ends
// the process, so the file fails and the run goes on.
function stallWatchdog(file) {
  const limit = Number(process.env.FACTORY_TEST_STALL_SECONDS) || STALL_SECONDS;
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const now = () => Math.floor(Date.now() / 1000);
  Atomics.store(beat, 0, now());
  setInterval(() => Atomics.store(beat, 0, now()), 1000).unref();
  const worker = new Worker(new URL('./stall-watchdog.mjs', import.meta.url), { workerData: { beat, limit, file, pid: process.pid } });
  worker.unref();
}
