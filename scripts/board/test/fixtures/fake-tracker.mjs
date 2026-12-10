// Starts fake-tracker-server.mjs (a fake Jira or Azure Boards) on a worker thread, and returns its URL and controls.
// The worker answers while a synchronous tracker call (or a spawnSync of the board CLI) blocks the test's thread.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-tracker-server.mjs');

export async function startFakeTracker(kind, { prefix = '', auth }) {
  const worker = new Worker(SERVER, { workerData: { kind, prefix, auth } });
  const { port } = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  const root = `http://127.0.0.1:${port}`;
  return {
    url: `${root}${prefix}`,
    state: async () => (await fetch(`${root}/__fake/state`)).json(),
    seed: async (data) => fetch(`${root}/__fake/seed`, { method: 'POST', body: JSON.stringify(data) }),
    fail: async (rule) => fetch(`${root}/__fake/fail`, { method: 'POST', body: JSON.stringify(rule) }),
    close: () => worker.terminate(),
  };
}
